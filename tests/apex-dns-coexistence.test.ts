import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";

// A zone apex can hold a tunnel's (flattened) CNAME next to MX/TXT — e.g.
// Cloudflare Email Routing's MX + SPF. These tests run the real create / reuse
// / rollback / delete / TTL-reap code against an in-memory fake of the
// Cloudflare API (stubbed `fetch`) and check that only the tunnel's own
// records are ever touched.

vi.mock("../src/connector/process.js", () => ({ stopConnector: vi.fn(async () => true) }));

interface FakeRecord {
  id: string; type: string; name: string; content: string; ttl: number;
  proxied?: boolean; comment?: string | null; emailRouting?: boolean;
}
interface Call { method: string; path: string }

const ZONE = { id: "zone-1", name: "example.com" };
const cf = { token: "test-token", accountId: "acc-1" };
const WEB = new Set(["A", "AAAA", "CNAME"]);

/** Minimal Cloudflare API: zones, DNS records, tunnels. Records every call. */
function fakeCloudflare() {
  const records = new Map<string, FakeRecord>();
  const tunnels = new Map<string, { id: string; name: string; deleted_at?: string | null }>();
  const calls: Call[] = [];
  let seq = 0;
  const state = { rejectCnameWith: undefined as string | undefined };

  const ok = (result: unknown, status = 200) =>
    new Response(JSON.stringify({ success: true, errors: [], result }), { status });
  const fail = (status: number, message: string, code = 1000) =>
    new Response(JSON.stringify({ success: false, errors: [{ code, message }], result: null }), { status });

  const handler = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/client\/v4/, "");
    const method = (init.method ?? "GET").toUpperCase();
    calls.push({ method, path: `${path}${url.search}` });
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    let m: RegExpMatchArray | null;

    if (method === "GET" && path === "/zones") {
      const name = url.searchParams.get("name");
      return ok(name === ZONE.name ? [ZONE] : name === null ? [ZONE] : []);
    }
    if ((m = path.match(/^\/zones\/([^/]+)\/dns_records$/))) {
      if (m[1] !== ZONE.id) return fail(404, "zone not found");
      if (method === "GET") {
        const name = url.searchParams.get("name");
        const type = url.searchParams.get("type");
        return ok([...records.values()].filter((r) => (!name || r.name === name) && (!type || r.type === type)));
      }
      if (method === "POST") {
        if (state.rejectCnameWith) return fail(400, state.rejectCnameWith, 81053);
        const same = [...records.values()].filter((r) => r.name === body.name);
        const apex = body.name === ZONE.name;
        const clash = apex ? same.some((r) => WEB.has(r.type)) : same.length > 0;
        if (clash) return fail(400, "An A, AAAA, or CNAME record with that host already exists.", 81053);
        const rec: FakeRecord = { id: `rec-new-${++seq}`, ...body };
        records.set(rec.id, rec);
        return ok(rec);
      }
    }
    if ((m = path.match(/^\/zones\/([^/]+)\/dns_records\/([^/]+)$/))) {
      const rec = records.get(m[2]!);
      if (!rec) return fail(404, "Record not found", 81044);
      if (method === "DELETE") {
        if (rec.emailRouting) return fail(400, "This record is managed by Email Routing. Disable Email Routing to modify/delete this record.");
        records.delete(rec.id);
        return ok({ id: rec.id });
      }
      return fail(400, `fake: ${method} on a DNS record is not expected`);
    }
    if (path === `/accounts/${cf.accountId}/cfd_tunnel`) {
      if (method === "POST") {
        const t = { id: `tun-new-${++seq}`, name: body.name, deleted_at: null };
        tunnels.set(t.id, t);
        return ok(t);
      }
      if (method === "GET") return ok([...tunnels.values()]);
    }
    if ((m = path.match(new RegExp(`^/accounts/${cf.accountId}/cfd_tunnel/([^/]+)(/.*)?$`)))) {
      const t = tunnels.get(m[1]!);
      if (!t) return fail(404, "Tunnel not found", 1003);
      const sub = m[2] ?? "";
      if (sub === "" && method === "GET") return ok(t);
      if (sub === "" && method === "DELETE") { tunnels.delete(t.id); return ok(t); }
      if (sub === "/token" && method === "GET") return ok(`token-for-${t.id}`);
      if (sub === "/configurations" && method === "PUT") return ok({});
      if (sub === "/connections" && method === "DELETE") return ok(null);
    }
    return fail(400, `fake: unrouted ${method} ${path}`);
  };

  const add = (r: Omit<FakeRecord, "ttl"> & { ttl?: number }) => {
    const rec = { ttl: 1, ...r } as FakeRecord;
    records.set(rec.id, rec);
    return rec;
  };
  const addTunnel = (id: string, name = `ct-${id}`) => { tunnels.set(id, { id, name, deleted_at: null }); };
  /** DNS writes (anything but GET) that targeted one of these record ids. */
  const writesTo = (ids: string[]) =>
    calls.filter((c) => c.method !== "GET" && ids.some((id) => c.path.includes(`/dns_records/${id}`)));
  const dnsWrites = () => calls.filter((c) => c.method !== "GET" && c.path.includes("/dns_records"));
  const unrouted = () => calls.filter((c) => c.path.includes("unrouted"));
  return { records, tunnels, calls, state, handler, add, addTunnel, writesTo, dnsWrites, unrouted };
}

type Fake = ReturnType<typeof fakeCloudflare>;

/** Email Routing's three MX records + its SPF TXT at the apex. */
function seedEmailRouting(api: Fake): FakeRecord[] {
  return [
    api.add({ id: "mx-1", type: "MX", name: ZONE.name, content: "route1.mx.cloudflare.net", ttl: 300, emailRouting: true }),
    api.add({ id: "mx-2", type: "MX", name: ZONE.name, content: "route2.mx.cloudflare.net", ttl: 300, emailRouting: true }),
    api.add({ id: "mx-3", type: "MX", name: ZONE.name, content: "route3.mx.cloudflare.net", ttl: 300, emailRouting: true }),
    api.add({ id: "txt-1", type: "TXT", name: ZONE.name, content: "\"v=spf1 include:_spf.mx.cloudflare.net ~all\"", ttl: 3600 }),
  ];
}

/** A running `*.example.com` tunnel that apex operations must never disturb. */
async function seedWildcard(api: Fake): Promise<FakeRecord> {
  const { upsertEntry } = await import("../src/connector/registry.js");
  api.addTunnel("tun-wild", "ct-wildcard-0001");
  const rec = api.add({
    id: "cname-wild", type: "CNAME", name: `*.${ZONE.name}`, content: "tun-wild.cfargotunnel.com",
    proxied: true, comment: "managed-by:cloudtunnel",
  });
  await upsertEntry(`*.${ZONE.name}`, {
    subdomain: "*", zone: ZONE.name, zoneId: ZONE.id, port: 9000, proto: "http",
    tunnelId: "tun-wild", dnsRecordId: rec.id, state: "running",
  });
  return rec;
}

const snapshot = (api: Fake, ids: string[]) => ids.map((id) => ({ ...api.records.get(id) }));
const apexCnames = (api: Fake) => [...api.records.values()].filter((r) => r.name === ZONE.name && r.type === "CNAME");
const apexOpts = (extra: Record<string, unknown> = {}) => ({
  name: "@", zone: ZONE.name, port: 8080, proto: "http" as const, host: "127.0.0.1", ...extra,
});

let api: Fake;
let tempDir: string;
beforeEach(() => {
  tempDir = mkdtempSync(join(os.tmpdir(), "ct-apex-"));
  vi.stubEnv("XDG_CONFIG_HOME", tempDir);
  vi.resetModules();
  api = fakeCloudflare();
  vi.stubGlobal("fetch", vi.fn(api.handler));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(tempDir, { recursive: true, force: true });
});

describe("apex with Email Routing MX/TXT only", () => {
  it.each([false, true])("creates the tunnel CNAME without touching MX/TXT (force=%s)", async (force) => {
    const { createTunnelSubdomain } = await import("../src/core/orchestrator-create.js");
    const { getEntry } = await import("../src/connector/registry.js");
    const keep = seedEmailRouting(api).map((r) => r.id);
    const wild = await seedWildcard(api);
    const before = snapshot(api, [...keep, wild.id]);

    const res = await createTunnelSubdomain(cf, apexOpts({ force, expiresAt: new Date(Date.now() + 7_200_000).toISOString() }));

    expect(res.host.hostname).toBe(ZONE.name);
    const [cname] = apexCnames(api);
    expect(cname).toMatchObject({ content: `${res.tunnelId}.cfargotunnel.com`, proxied: true });
    expect(snapshot(api, [...keep, wild.id])).toEqual(before); // same ids, content, TTL
    expect(api.writesTo([...keep, wild.id])).toEqual([]);
    expect(api.dnsWrites()).toEqual([{ method: "POST", path: `/zones/${ZONE.id}/dns_records` }]);
    expect(getEntry(ZONE.name)).toMatchObject({ state: "running", tunnelId: res.tunnelId, dnsRecordId: cname!.id });
    expect(api.tunnels.has("tun-wild")).toBe(true);
    expect(api.unrouted()).toEqual([]);
  });

  it("an API caller (interactive: false) needs no replace flag when only MX/TXT exist", async () => {
    const { createTunnelSubdomain } = await import("../src/core/orchestrator-create.js");
    seedEmailRouting(api);
    await expect(createTunnelSubdomain(cf, apexOpts({ interactive: false }))).resolves.toMatchObject({ host: { hostname: ZONE.name } });
  });
});

describe("apex with a web record (A) next to MX/TXT", () => {
  it("refuses without --force and changes nothing", async () => {
    const { createTunnelSubdomain } = await import("../src/core/orchestrator-create.js");
    const { getEntry } = await import("../src/connector/registry.js");
    const keep = seedEmailRouting(api).map((r) => r.id);
    api.add({ id: "a-1", type: "A", name: ZONE.name, content: "203.0.113.10", ttl: 120 });
    const before = snapshot(api, [...keep, "a-1"]);

    await expect(createTunnelSubdomain(cf, apexOpts())).rejects.toThrow(/taken by a non-tunnel DNS record/);

    expect(snapshot(api, [...keep, "a-1"])).toEqual(before);
    expect(api.calls.filter((c) => c.method !== "GET")).toEqual([]); // no DNS or tunnel writes at all
    expect(getEntry(ZONE.name)).toBeUndefined();
  });

  it("with --force replaces only the A record", async () => {
    const { createTunnelSubdomain } = await import("../src/core/orchestrator-create.js");
    const keep = seedEmailRouting(api).map((r) => r.id);
    api.add({ id: "a-1", type: "A", name: ZONE.name, content: "203.0.113.10", ttl: 120 });
    const before = snapshot(api, keep);

    const res = await createTunnelSubdomain(cf, apexOpts({ force: true }));

    expect(api.records.has("a-1")).toBe(false);
    expect(apexCnames(api).map((r) => r.content)).toEqual([`${res.tunnelId}.cfargotunnel.com`]);
    expect(snapshot(api, keep)).toEqual(before);
    expect(api.writesTo(keep)).toEqual([]);
    expect(api.dnsWrites()).toEqual([
      { method: "DELETE", path: `/zones/${ZONE.id}/dns_records/a-1` },
      { method: "POST", path: `/zones/${ZONE.id}/dns_records` },
    ]);
  });

  it("leaves unknown record types alone even with --force", async () => {
    const { createTunnelSubdomain } = await import("../src/core/orchestrator-create.js");
    api.add({ id: "caa-1", type: "CAA", name: ZONE.name, content: "0 issue \"letsencrypt.org\"" });
    api.add({ id: "https-1", type: "HTTPS", name: ZONE.name, content: "1 . alpn=h2" });
    await createTunnelSubdomain(cf, apexOpts({ force: true }));
    expect(api.records.has("caa-1") && api.records.has("https-1")).toBe(true);
    expect(api.writesTo(["caa-1", "https-1"])).toEqual([]);
  });
});

describe("apex warm restart (reuse)", () => {
  it("reuses the tunnel when its CNAME sits next to MX/TXT — no new tunnel or DNS", async () => {
    const { createTunnelSubdomain } = await import("../src/core/orchestrator-create.js");
    const { upsertEntry, getEntry } = await import("../src/connector/registry.js");
    const keep = seedEmailRouting(api).map((r) => r.id);
    api.addTunnel("tun-apex", "ct-root-0001");
    api.add({
      id: "cname-apex", type: "CNAME", name: ZONE.name, content: "tun-apex.cfargotunnel.com",
      proxied: true, comment: "managed-by:cloudtunnel",
    });
    await upsertEntry(ZONE.name, {
      subdomain: "@", zone: ZONE.name, zoneId: ZONE.id, port: 8080, proto: "http",
      tunnelId: "tun-apex", dnsRecordId: "cname-apex", state: "running",
    });

    const res = await createTunnelSubdomain(cf, apexOpts({ reuse: true }));

    expect(res.tunnelId).toBe("tun-apex");
    expect(api.dnsWrites()).toEqual([]);
    expect(api.calls.filter((c) => c.method === "POST")).toEqual([]); // no createTunnel / createCname
    expect(api.records.has("cname-apex")).toBe(true);
    expect(api.writesTo(keep)).toEqual([]);
    expect(getEntry(ZONE.name)).toMatchObject({ tunnelId: "tun-apex", dnsRecordId: "cname-apex", state: "running" });
  });
});

describe("apex CNAME rejected by Cloudflare", () => {
  it("surfaces the API error, deletes the new tunnel, keeps every other record", async () => {
    const { createTunnelSubdomain } = await import("../src/core/orchestrator-create.js");
    const { getEntry } = await import("../src/connector/registry.js");
    const keep = seedEmailRouting(api).map((r) => r.id);
    const wild = await seedWildcard(api);
    const before = snapshot(api, [...keep, wild.id]);
    api.state.rejectCnameWith = "CNAME at the zone apex is not allowed for this zone.";

    await expect(createTunnelSubdomain(cf, apexOpts())).rejects.toThrow(/CNAME at the zone apex is not allowed/);

    expect([...api.tunnels.keys()]).toEqual(["tun-wild"]); // the new tunnel was rolled back
    expect(apexCnames(api)).toEqual([]);
    expect(snapshot(api, [...keep, wild.id])).toEqual(before);
    expect(api.writesTo([...keep, wild.id])).toEqual([]);
    expect(getEntry(ZONE.name)).toBeUndefined();
    expect(getEntry(`*.${ZONE.name}`)).toMatchObject({ tunnelId: "tun-wild" });
  });
});

describe("apex release (delete / TTL expiry)", () => {
  async function upApex(): Promise<{ tunnelId: string; keep: string[]; wild: FakeRecord }> {
    const { createTunnelSubdomain } = await import("../src/core/orchestrator-create.js");
    const keep = seedEmailRouting(api).map((r) => r.id);
    const wild = await seedWildcard(api);
    const { tunnelId } = await createTunnelSubdomain(cf, apexOpts({ expiresAt: new Date(Date.now() - 1000).toISOString() }));
    api.calls.length = 0;
    return { tunnelId, keep, wild };
  }

  function expectOnlyApexReleased(tunnelId: string, keep: string[], wild: FakeRecord): void {
    expect(apexCnames(api)).toEqual([]);
    expect(api.tunnels.has(tunnelId)).toBe(false);
    expect([...api.records.keys()].sort()).toEqual([...keep, wild.id].sort());
    expect(api.tunnels.has("tun-wild")).toBe(true);
    expect(api.writesTo([...keep, wild.id])).toEqual([]);
    expect(api.dnsWrites()).toHaveLength(1); // the apex CNAME, by id
  }

  it("delete removes only the apex tunnel + its CNAME", async () => {
    const { removeTunnelSubdomain } = await import("../src/core/orchestrator-manage.js");
    const { getEntry } = await import("../src/connector/registry.js");
    const { tunnelId, keep, wild } = await upApex();
    await removeTunnelSubdomain(cf, ZONE.name, { quiet: true });
    expectOnlyApexReleased(tunnelId, keep, wild);
    expect(getEntry(ZONE.name)).toBeUndefined();
    expect(getEntry(`*.${ZONE.name}`)).toBeDefined();
  });

  it("TTL expiry (reapStale) releases the apex only, never the wildcard", async () => {
    const { reapStale } = await import("../src/core/orchestrator-manage.js");
    const { upsertEntry } = await import("../src/connector/registry.js");
    const { tunnelId, keep, wild } = await upApex();
    // The wildcard is alive (no expiry, no in-process owner) and must survive.
    await upsertEntry(`*.${ZONE.name}`, { expiresAt: undefined });
    expect(await reapStale(cf)).toEqual([ZONE.name]);
    expectOnlyApexReleased(tunnelId, keep, wild);
  });

  it("deleting the wildcard leaves the apex tunnel and MX/TXT untouched", async () => {
    const { removeTunnelSubdomain } = await import("../src/core/orchestrator-manage.js");
    const { tunnelId, keep } = await upApex();
    const apexCname = apexCnames(api)[0]!;
    await removeTunnelSubdomain(cf, `*.${ZONE.name}`, { quiet: true });
    expect(api.records.has(apexCname.id) && api.tunnels.has(tunnelId)).toBe(true);
    expect(api.writesTo([...keep, apexCname.id])).toEqual([]);
    expect(api.tunnels.has("tun-wild") || api.records.has("cname-wild")).toBe(false);
  });

  it("delete -f of an untracked apex resolves the apex zone (not the TLD)", async () => {
    const { removeTunnelSubdomain } = await import("../src/core/orchestrator-manage.js");
    const { removeEntry } = await import("../src/connector/registry.js");
    const { tunnelId, keep, wild } = await upApex();
    await removeEntry(ZONE.name);
    await removeTunnelSubdomain(cf, ZONE.name, { force: true, quiet: true });
    expectOnlyApexReleased(tunnelId, keep, wild);
  });
});

describe("below the apex (unchanged behavior)", () => {
  it("a TXT on a subdomain still counts as a conflict", async () => {
    const { createTunnelSubdomain } = await import("../src/core/orchestrator-create.js");
    api.add({ id: "txt-sub", type: "TXT", name: `api.${ZONE.name}`, content: "\"verify\"" });
    await expect(createTunnelSubdomain(cf, { name: "api", zone: ZONE.name, port: 8080, proto: "http" }))
      .rejects.toThrow(/taken by a non-tunnel DNS record/);
    expect(api.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });
});
