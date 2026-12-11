import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// Bundle the fake reviewer's code so it can run with the real filesystem boundary.
export const providerFixtureUrl = "data:text/javascript;base64," +
  readFileSync(new URL("./provider-evidence.mjs", import.meta.url)).toString("base64");

// Lifecycle fixtures which intentionally write external PID or mutation markers
// exercise the explicit host mode using a synthetic profile.
export function fixtureHostProfile(t) {
  const home = mkdtempSync(path.join(os.tmpdir(), "jig-test-cursor-profile-"));
  const config = path.join(home, ".cursor");
  mkdirSync(config);
  writeFileSync(path.join(config, "cli-config.json"), "{}");
  const previous = process.env.CURSOR_CONFIG_DIR;
  const previousHome = process.env.HOME;
  process.env.CURSOR_CONFIG_DIR = config;
  process.env.HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_CONFIG_DIR;
    else process.env.CURSOR_CONFIG_DIR = previous;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });
}
