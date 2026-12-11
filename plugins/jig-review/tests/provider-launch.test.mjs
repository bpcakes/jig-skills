import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { canBorrowCursorLogin } from "../skills/panel-review/scripts/cursor-installation.mjs";
import { bundledProviderBridge, commandEnvironment } from "../skills/review-fix-loop/scripts/job-runtime.mjs";

import {
  PARENT_SESSION_VARIABLES,
  childEnvironment,
  cursorReleaseDirectory,
  findExecutable,
  resolveCursorExecutable,
  launchExecutable,
  normalizeLauncher,
  preflightExecutables,
  resolveProviderLaunch,
} from "../skills/panel-review/scripts/provider-launch.mjs";

test("executable resolution skips unusable candidates and continues on PATH", t => {
  const dir = mkdtempSync(path.join(tmpdir(), "jig-path-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  symlinkSync("review", path.join(dir, "review"));
  const good = path.join(bin, "review");
  writeFileSync(good, "", { mode: 0o700 });
  const bad = [dir, path.join(dir, "x".repeat(5000))];
  assert.equal(findExecutable("review", dir, { PATH: [...bad, bin].join(path.delimiter) }), good);
  assert.equal(findExecutable("review", dir, { PATH: bad.join(path.delimiter) }), null);
});

test("automatic Cursor selection continues past checkout candidates while an explicit override is exact", t => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "jig-cursor-path-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  const installed = path.join(root, "bin");
  const aliases = path.join(root, "aliases");
  for (const dir of [repo, installed, aliases]) mkdirSync(dir);
  const local = path.join(repo, "cursor-agent"), external = path.join(installed, "cursor-agent");
  for (const file of [local, external]) writeFileSync(file, "", { mode: 0o700 });
  symlinkSync(local, path.join(aliases, "cursor-agent"));
  const env = { PATH: [repo, aliases, installed].join(path.delimiter) };
  assert.equal(resolveCursorExecutable(repo, env).executable, external);
  assert.equal(resolveCursorExecutable(repo, env, { override: "./cursor-agent" }).executable, local);
  assert.equal(resolveCursorExecutable(repo, { PATH: repo }), null);
});

test("saved Cursor grants belong only to the active release in the OS account's installation", async t => {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), "jig-installed-cursor-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const account = { uid: process.getuid(), homedir: home };
  const bin = path.join(home, ".local/bin"), repo = path.join(home, "repo");
  const active = path.join(home, ".local/share/cursor-agent/versions/fixture");
  for (const dir of [bin, repo, active]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const binary = path.join(active, "cursor-agent");
  writeFileSync(binary, "", { mode: 0o700 });
  assert.equal(cursorReleaseDirectory(binary, account), null, "an incomplete distribution is not mounted");
  writeFileSync(path.join(active, "node"), "", { mode: 0o700 });
  writeFileSync(path.join(active, "index.js"), "");
  assert.equal(cursorReleaseDirectory(binary, account), active, "a pinned release can read its runtime without an active link");
  const trusted = () => canBorrowCursorLogin(binary, { deadlineAt: Date.now() + 5000 }, account);
  assert.equal(await trusted(), false, "unregistered release");
  symlinkSync(binary, path.join(bin, "cursor-agent"));
  assert.equal(await trusted(), true);
  const cursor = resolveCursorExecutable(repo, { HOME: home, PATH: bin });
  assert.equal(cursor.installedLoginCandidate, false, "overriding HOME cannot designate an account installation");
  assert.equal(cursor.distribution, null);
  const modules = path.join(active, "modules");
  mkdirSync(modules);
  const module = path.join(modules, "runtime.js");
  writeFileSync(module, "fixture", { mode: 0o600 });
  assert.equal(await trusted(), true);
  if (process.platform === "darwin") {
    execFileSync("/bin/chmod", ["+a", "everyone allow list,search,readattr,file_inherit,directory_inherit", home]);
    execFileSync("/bin/chmod", ["+a", "everyone allow read,readextattr,readsecurity", module]);
    assert.equal(await trusted(), true, "read-only ACLs on the installation and its ancestors");
    execFileSync("/bin/chmod", ["+a", "everyone allow write", module]);
    assert.equal(await trusted(), false, "writable ACL");
    execFileSync("/bin/chmod", ["-N", module]);
    execFileSync("/bin/chmod", ["+a", "everyone allow delete_child", modules]);
    assert.equal(await trusted(), false, "permission to replace an installed module");
    execFileSync("/bin/chmod", ["-N", modules]);
  }
  chmodSync(module, 0o666);
  assert.equal(await trusted(), false, "writable transitive module");
  chmodSync(module, 0o600);
  symlinkSync(module, path.join(active, "linked.js"));
  assert.equal(await trusted(), false, "linked payload");
  rmSync(path.join(active, "linked.js"));
  chmodSync(active, 0o777);
  assert.equal(await trusted(), false, "shared writable release");
});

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
  const proxies = { ALL_PROXY: "http://catch-all", all_proxy: "http://lower-all", HTTPS_PROXY: "http://tls-route", HTTP_PROXY: "http://plain-route", NO_PROXY: "local.invalid",
    https_proxy: "http://lower-tls", http_proxy: "http://lower-plain", no_proxy: "other.invalid" };
  for (const provider of ["claude", "codex", "cursor", "antigravity"]) {
    const inherited = { ...proxies, UNRELATED: "private" };
    const worker = commandEnvironment({ role: "review", assignment: { provider }, environmentFrom: Object.keys(inherited) }, inherited);
    assert.deepEqual(childEnvironment(worker, {}, provider), proxies);
  }
});

test("native accounts retain the login identity through both environment filters", () => {
  const identity = { USER: "account", LOGNAME: "login" };
  for (const provider of ["claude", "codex", "cursor", "antigravity"]) {
    const worker = commandEnvironment({ role: "review", assignment: { provider } }, { ...identity, FOREIGN_TOKEN: "private" });
    assert.deepEqual(childEnvironment(worker, {}, provider), identity);
  }
});

test("private endpoint trust follows the selected reviewer through worker and child environments", () => {
  const certificates = { CODEX_CA_CERTIFICATE: "/codex.pem", SSL_CERT_FILE: "/fallback.pem", NODE_EXTRA_CA_CERTS: "/claude.pem" };
  const inherited = { ...certificates, NODE_OPTIONS: "--some-option", NODE_TLS_REJECT_UNAUTHORIZED: "0" };
  for (const [provider, expected] of Object.entries({
    codex: { CODEX_CA_CERTIFICATE: "/codex.pem", SSL_CERT_FILE: "/fallback.pem" },
    claude: { NODE_EXTRA_CA_CERTS: "/claude.pem" }, cursor: {}, antigravity: {},
  })) {
    for (const environmentFrom of [[], Object.keys(inherited)]) {
      const worker = commandEnvironment({ role: "review", assignment: { provider }, environmentFrom }, inherited);
      assert.deepEqual(childEnvironment(worker, {}, provider), expected);
    }
  }
});

test("the Cursor worker anchors credential locators before entering an assignment copy", () => {
  const request = { role: "review", assignment: { provider: "cursor" }, cwd: "/assignment",
    command: [process.execPath, bundledProviderBridge, "cursor"],
    environment: { AWS_SHARED_CREDENTIALS_FILE: "selected-account" } };
  const inherited = { GOOGLE_APPLICATION_CREDENTIALS: "../account", KUBECONFIG: ["relative", "", "/absolute"].join(path.delimiter) };
  const worker = commandEnvironment(request, inherited);
  assert.equal(worker.GOOGLE_APPLICATION_CREDENTIALS, path.resolve("../account"));
  assert.equal(worker.AWS_SHARED_CREDENTIALS_FILE, "/assignment/selected-account");
  assert.equal(worker.KUBECONFIG, [path.resolve("relative"), "/absolute"].join(path.delimiter));
  assert.deepEqual(childEnvironment(worker, {}, "cursor"), {});
  const custom = commandEnvironment({ ...request, command: ["custom-reviewer"], environment: {} }, inherited);
  assert.equal(custom.GOOGLE_APPLICATION_CREDENTIALS, undefined);
  assert.equal(custom.KUBECONFIG, undefined);
});

test("the Cursor worker binds profile selectors to their original directory", () => {
  const request = { role: "review", command: [process.execPath, bundledProviderBridge, "cursor"],
    cwd: "/isolated/checkout", assignment: { provider: "cursor", sourceRepository: "/original/checkout" } };
  const selectors = { CURSOR_CONFIG_DIR: "../profile", XDG_CONFIG_HOME: "config" };
  const inherited = commandEnvironment(request, selectors);
  assert.equal(inherited.CURSOR_CONFIG_DIR, path.resolve("../profile"));
  assert.equal(inherited.XDG_CONFIG_HOME, path.resolve("config"));
  const configured = commandEnvironment({ ...request, environment: selectors }, {});
  assert.equal(configured.CURSOR_CONFIG_DIR, "/original/profile");
  assert.equal(configured.XDG_CONFIG_HOME, "/original/checkout/config");
});

test("the bundled Claude transport carries only the chosen backend through both filters", () => {
  const cases = [
    ["CLAUDE_CODE_USE_BEDROCK", { AWS_SESSION_TOKEN: "aws", AWS_PROFILE: "team", AWS_REGION: "us-west-2" }],
    ["CLAUDE_CODE_USE_VERTEX", { GOOGLE_APPLICATION_CREDENTIALS: "/adc", CLOUD_ML_REGION: "global", ANTHROPIC_VERTEX_PROJECT_ID: "project" }],
    ["CLAUDE_CODE_USE_FOUNDRY", { ANTHROPIC_FOUNDRY_API_KEY: "azure", ANTHROPIC_FOUNDRY_RESOURCE: "deployment" }],
  ];
  const backends = Object.assign({}, ...cases.map(([, settings]) => settings));
  for (const [selector, settings] of cases) {
    const inherited = { ...backends, [selector]: "1", ANTHROPIC_API_KEY: "other-account", UNRELATED: "private" };
    const request = { role: "review", command: [process.execPath, bundledProviderBridge, "claude"], assignment: { provider: "claude" } };
    const worker = commandEnvironment(request, inherited);
    assert.deepEqual(childEnvironment(worker, {}, "claude"), { [selector]: "1", ...settings });
    for (const options of [{ launcher: "auto" }, { configDir: "/selected" }]) {
      const account = commandEnvironment({ ...request, assignment: { ...request.assignment, providerOptions: options } }, inherited);
      assert.deepEqual(childEnvironment(account, {}, "claude", options), {});
    }
    const custom = commandEnvironment({ ...request, command: ["custom"] }, inherited);
    for (const name of Object.keys(settings)) assert.equal(custom[name], undefined);
  }
});

test("ambiguous Claude routing reaches the adapter without a fallback account", () => {
  const inherited = { CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_USE_VERTEX: "1", AWS_SESSION_TOKEN: "private", ANTHROPIC_API_KEY: "other" };
  const request = { role: "review", command: [process.execPath, bundledProviderBridge, "claude"], assignment: { provider: "claude" } };
  const worker = commandEnvironment(request, inherited);
  assert.equal(worker.AWS_SESSION_TOKEN, undefined);
  assert.equal(worker.ANTHROPIC_API_KEY, undefined);
  assert.throws(() => childEnvironment(worker, {}, "claude"), error => error.retryable === false && /Multiple Claude cloud backends/.test(error.message));
  assert.equal(childEnvironment({ CLAUDE_CODE_USE_VERTEX: "true" }, {}, "claude").CLAUDE_CODE_USE_VERTEX, "1");
});

test("catch-all proxy routing is scoped to review or explicitly named by another role", () => {
  const env = { ALL_PROXY: "http://account:fixture@proxy", all_proxy: "http://proxy", HTTPS_PROXY: "http://tls" };
  for (const role of ["review", "adjudicate", "validate", "repair", "triage"]) {
    const request = { role, assignment: { provider: "codex" } };
    const worker = commandEnvironment(request, env);
    assert.equal(worker.HTTPS_PROXY, env.HTTPS_PROXY);
    for (const name of ["ALL_PROXY", "all_proxy"]) {
      assert.equal(worker[name], ["review", "adjudicate"].includes(role) ? env[name] : undefined);
      assert.equal(commandEnvironment({ ...request, environmentFrom: [name] }, env)[name], env[name]);
    }
  }
});
