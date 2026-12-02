import { vi } from "vitest";

/**
 * Keep every test out of the real cloudtunnel config dir (registry, locks,
 * logs, credentials). Tests point `XDG_CONFIG_HOME` at a temp dir, but
 * env-paths only honors XDG_* on Linux — on macOS/Windows it resolves to
 * ~/Library/Preferences / %APPDATA% and tests would read and write the
 * developer's live tunnels. So resolve like Linux everywhere: under
 * `XDG_CONFIG_HOME` when set, otherwise under a throwaway temp dir.
 */
vi.mock("env-paths", async () => {
  const { mkdtempSync } = await import("node:fs");
  const os = await import("node:os");
  const { join } = await import("node:path");
  const fallback = mkdtempSync(join(os.tmpdir(), "ct-test-config-"));
  return {
    default: (name: string) => {
      const base = join(process.env.XDG_CONFIG_HOME || fallback, name);
      return { config: base, data: base, cache: base, log: base, temp: base };
    },
  };
});
