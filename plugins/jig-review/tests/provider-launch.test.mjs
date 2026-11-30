import assert from "node:assert/strict";
import test from "node:test";
import { commandEnvironment } from "../skills/review-fix-loop/scripts/job-runtime.mjs";

import {
  PARENT_SESSION_VARIABLES,
  childEnvironment,
  launchExecutable,
  normalizeLauncher,
  preflightExecutables,
  resolveProviderLaunch,
} from "../skills/panel-review/scripts/provider-launch.mjs";

test("launcher values normalize to none, auto, or a Jig home", () => {
  assert.equal(normalizeLauncher(null), "none");
  assert.equal(normalizeLauncher(undefined), "none");
  assert.equal(normalizeLauncher(" auto "), "auto");
  assert.equal(normalizeLauncher("none"), "none");
  assert.equal(normalizeLauncher("home:work"), "home:work");
  assert.equal(normalizeLauncher("home:~/.claude-work"), "home:~/.claude-work");
  assert.throws(() => normalizeLauncher("", "--claude-launcher"), /--claude-launcher must not be blank/);
  assert.throws(() => normalizeLauncher("home:"), /requires a Jig home name or path/);
  assert.throws(() => normalizeLauncher("home:-x"), /must not begin with -/);
  assert.throws(() => normalizeLauncher("home:a\nb"), /single name or path/);
  assert.throws(() => normalizeLauncher("picker"), /Use none, auto, or home:<name>/);
});

test("launch resolution forwards adapter arguments exactly after the Jig launch command", () => {
  const args = ["-p", "--output-format", "json"];
  assert.deepEqual(
    resolveProviderLaunch({ provider: "claude", launcher: "none", executable: "claude", args, inherited: {} }),
    { command: "claude", args, launcher: "none" },
  );
  assert.deepEqual(
    resolveProviderLaunch({ provider: "claude", launcher: "auto", executable: "claude", args, inherited: {} }),
    { command: "jig", args: ["claude", "launch", "--auto", "--", ...args], launcher: "auto" },
  );
  assert.deepEqual(
    resolveProviderLaunch({ provider: "codex", launcher: "home:work", executable: "codex", args: ["exec", "-"], inherited: { JIG_LAUNCHER_BIN: "/opt/jig" } }),
    { command: "/opt/jig", args: ["codex", "launch", "work", "--", "exec", "-"], launcher: "home:work" },
  );
  assert.equal(
    resolveProviderLaunch({ provider: "codex", launcher: "auto", executable: "codex", args: [], inherited: { JIG_LAUNCHER_BIN: "/opt/jig" }, jigBin: "/tmp/jig" }).command,
    "/tmp/jig",
  );
  assert.throws(
    () => resolveProviderLaunch({ provider: "cursor", launcher: "auto", executable: "cursor-agent", args: [], inherited: {} }),
    /support Claude and Codex, not cursor/,
  );
  assert.throws(
    () => resolveProviderLaunch({ provider: "claude", launcher: "auto", executable: "claude", args: [], inherited: { JIG_LAUNCHER_BIN: " " } }),
    /JIG_LAUNCHER_BIN must not be blank/,
  );
});

test("preflight resolves the executable a launch will start", () => {
  assert.equal(launchExecutable("claude", "none", "claude", {}), "claude");
  assert.equal(launchExecutable("claude", "auto", "claude", {}), "jig");
  assert.equal(launchExecutable("codex", "home:work", "codex", { JIG_LAUNCHER_BIN: "/opt/jig" }), "/opt/jig");
  assert.equal(launchExecutable("cursor", "none", "cursor-agent", {}), "cursor-agent");
  assert.throws(() => launchExecutable("cursor", "auto", "cursor-agent", {}), /not cursor/);
});

test("preflight lists every executable a bundled launch needs", () => {
  assert.deepEqual(preflightExecutables("claude", "none", "claude", {}), ["claude"]);
  assert.deepEqual(preflightExecutables("codex", "none", "codex", {}), ["codex"]);
  assert.deepEqual(preflightExecutables("claude", "auto", "claude", {}), ["jig"]);
  assert.deepEqual(preflightExecutables("codex", "auto", "codex", { JIG_LAUNCHER_BIN: "/opt/jig" }), ["/opt/jig", "codex"], "the Codex adapter renders with codex before Jig launches it");
  assert.throws(() => preflightExecutables("cursor", "auto", "cursor-agent", {}), /not cursor/);
});

test("child environment only exposes the selected provider credentials", () => {
  const inherited = Object.fromEntries(PARENT_SESSION_VARIABLES.map((name) => [name, "parent"]));
  Object.assign(inherited, {
    PATH: "/usr/bin",
    CLAUDE_CONFIG_DIR: "/home/user/.claude-work",
    CLAUDE_CODE_OAUTH_TOKEN: "token",
    CODEX_HOME: "/home/user/.codex-work",
    ANTHROPIC_API_KEY: "key", OPENAI_API_KEY: "elsewhere", CURSOR_API_KEY: "cursor-key",
    ORDINARY_VARIABLE: "canary", AWS_SESSION_TOKEN: "cloud-key",
  });
  const environment = childEnvironment(inherited, { CLAUDE_CONFIG_DIR: "/tmp/profile", CODEX_HOME: null }, "claude");
  for (const name of PARENT_SESSION_VARIABLES) assert.equal(environment[name], undefined, name);
  assert.equal(environment.PATH, "/usr/bin");
  assert.equal(environment.CLAUDE_CONFIG_DIR, "/tmp/profile");
  assert.equal(environment.CLAUDE_CODE_OAUTH_TOKEN, "token");
  assert.equal(environment.ANTHROPIC_API_KEY, "key");
  for (const name of ["CODEX_HOME", "ORDINARY_VARIABLE", "AWS_SESSION_TOKEN", "OPENAI_API_KEY", "CURSOR_API_KEY"]) {
    assert.equal(Object.hasOwn(environment, name), false, name);
  }
  const codex = childEnvironment(inherited, {}, "codex");
  assert.deepEqual(codex, { PATH: "/usr/bin", CODEX_HOME: "/home/user/.codex-work", OPENAI_API_KEY: "elsewhere" });
  assert.deepEqual(childEnvironment(inherited, {}, "cursor"), { PATH: "/usr/bin", CURSOR_API_KEY: "cursor-key" });
  assert.equal(inherited.CLAUDECODE, "parent", "the inherited object is not mutated");
});

test("reviewers retain the worker's configured proxy routing through both environment filters", () => {
  const proxies = { HTTPS_PROXY: "http://tls-route", HTTP_PROXY: "http://plain-route", NO_PROXY: "local.invalid",
    https_proxy: "http://lower-tls", http_proxy: "http://lower-plain", no_proxy: "other.invalid" };
  for (const provider of ["claude", "codex", "cursor", "antigravity"]) {
    const inherited = { ...proxies, UNRELATED: "private" };
    const worker = commandEnvironment({ role: "review", assignment: { provider }, environmentFrom: Object.keys(inherited) }, inherited);
    assert.deepEqual(childEnvironment(worker, {}, provider), proxies);
  }
});
