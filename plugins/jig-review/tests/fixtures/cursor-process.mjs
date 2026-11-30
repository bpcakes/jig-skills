import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// Bundle the fake reviewer's code so it can run with the real filesystem boundary.
export const providerFixtureUrl = "data:text/javascript;base64," +
  readFileSync(new URL("./provider-evidence.mjs", import.meta.url)).toString("base64");

// Lifecycle fixtures which intentionally write external PID or mutation markers
// exercise the explicit host mode using a synthetic profile.
export function fixtureHostProfile(t) {
  const config = mkdtempSync(path.join(os.tmpdir(), "jig-test-cursor-profile-"));
  writeFileSync(path.join(config, "cli-config.json"), "{}");
  const previous = process.env.CURSOR_CONFIG_DIR;
  process.env.CURSOR_CONFIG_DIR = config;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_CONFIG_DIR;
    else process.env.CURSOR_CONFIG_DIR = previous;
    rmSync(config, { recursive: true, force: true });
  });
}
