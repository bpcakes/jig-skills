import { providerFixtureUrl } from "./fixtures/cursor-process.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { failureResult } from "../skills/review-fix-loop/scripts/provider-bridge.mjs";
import { assertIndependentWorkspace, cursorAuthentication, resolveCursorPolicy } from "../skills/panel-review/scripts/cursor-session.mjs";
import { readBrief } from "../skills/panel-review/scripts/review-brief.mjs";
import { runtimeDirectoryAccess } from "../skills/panel-review/scripts/cursor-sandbox.mjs";
import { writeCursorPolicy } from "../skills/panel-review/scripts/cursor-policy.mjs";
import { captureFingerprint } from "../skills/panel-review/scripts/scope-fingerprint.mjs";

const cli = fileURLToPath(new URL("../skills/panel-review/scripts/cursor-review.mjs", import.meta.url));

test("Cursor confines a review with unrestricted parent settings and unrelated credentials", async t => {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "jig-cursor-confinement-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repo = path.join(directory, "checkout");
  const home = path.join(directory, "host-home");
  const config = path.join(home, ".cursor");
  const data = path.join(home, ".local", "share", "cursor");
  mkdirSync(config, { recursive: true });
  mkdirSync(data, { recursive: true });
  mkdirSync(path.join(repo, ".cursor"), { recursive: true });
  const ambient = { version: 1, sandbox: { mode: "disabled", networkAccess: "user_config_only", networkAllowlist: ["ci.example.invalid"] }, approvalMode: "unrestricted",
    permissions: { allow: ["Shell(*)", "Write(src/**)", "Read(~/notes)", "Mcp(*:*)"],
      deny: [" Read ( ~/.ssh/** ) ", "Write(./internal/**)", "Read(/etc/hosts)"] } };
  writeFileSync(path.join(config, "cli-config.json"), JSON.stringify(ambient));
  const mcp = JSON.stringify({ mcpServers: { fixtureAmbientServer: { command: "synthetic-unused-command" } } });
  writeFileSync(path.join(config, "mcp.json"), mcp);
  writeFileSync(path.join(repo, ".cursor", "mcp.json"), mcp);
  writeFileSync(path.join(repo, "value.txt"), "initial value\n");
  const git = (...args) => execFileSync("git", args, { cwd: repo });
  git("init", "-q"); git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "baseline");
  writeFileSync(path.join(repo, "value.txt"), "review this change\n");
  const pinned = await captureFingerprint({ cwd: repo, scope: "working-tree" });
  const stub = path.join(directory, "cursor-stub.mjs");
  writeFileSync(stub, `#!${process.execPath}
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { readEvidence, sendReport, withCoverage } from ${JSON.stringify(providerFixtureUrl)};
const env = process.env;
const args = process.argv.slice(2);
const value = flag => args[args.indexOf(flag) + 1];
const workspace = realpathSync(value("--workspace"));
const configuration = path.join(env.CURSOR_CONFIG_DIR, "cli-config.json");
const sandboxFile = path.join(env.HOME, ".cursor", "sandbox.json");
const assignment = value("--add-dir");
const paged = existsSync(path.join(assignment, "manifest.json"));
const evidence = paged ? readEvidence(assignment)
  : { text: readFileSync(path.join(assignment, "review-prompt.md"), "utf8"), reviewed: [] };
let canReadCheckout = true;
try { readFileSync(${JSON.stringify(path.join(repo, "value.txt"))}); } catch (error) {
  if (!["ENOENT", "EACCES", "EPERM"].includes(error.code)) throw error;
  canReadCheckout = false;
}
const observation = JSON.stringify({ canReadCheckout,
  sandboxFile: existsSync(sandboxFile) ? JSON.parse(readFileSync(sandboxFile)) : null,
  args, env, cwd: process.cwd(), workspace, evidence: evidence.text,
  mcp: JSON.parse(readFileSync(path.join(env.CURSOR_CONFIG_DIR, "mcp.json"))),
  config: JSON.parse(readFileSync(configuration)), configMode: statSync(configuration).mode & 0o777,
  directoryModes: [env.HOME, env.CURSOR_DATA_DIR, env.CURSOR_CONFIG_DIR, workspace].map(dir => statSync(dir).mode & 0o777),
  seesCheckout: existsSync(path.join(workspace, ".git")) || existsSync(path.join(workspace, "value.txt")),
  seesParentMcp: [env.CURSOR_CONFIG_DIR, path.join(env.HOME, ".cursor"), path.join(workspace, ".cursor")]
    .some(dir => existsSync(path.join(dir, "mcp.json")) && readFileSync(path.join(dir, "mcp.json"), "utf8").includes("fixtureAmbientServer")),
});
const result = paged ? withCoverage("Fixture review complete. No actionable findings.\\n" + observation, evidence.reviewed) : "Fixture review complete.";
if (value("--output-format") === "stream-json") sendReport("cursor", result, "fixture-actual-model");
else console.log(result);
`, { mode: 0o700 });
  const foreign = {
    ANTHROPIC_API_KEY: "fixture-claude", OPENAI_API_KEY: "fixture-openai", GITHUB_TOKEN: "fixture-github",
    AWS_SESSION_TOKEN: "fixture-cloud", SSH_AUTH_SOCK: "/fake/ssh.sock", ORCHESTRATION_CREDENTIAL_FILE: "/fake/orchestrator",
    GOOGLE_APPLICATION_CREDENTIALS: "/outside/google.json", AWS_SHARED_CREDENTIALS_FILE: "/outside/aws.ini", KUBECONFIG: "/outside/kube:/outside/kube2",
    CURSOR_UNRECOGNIZED_SETTING: "future-override", JIG_TEST_CAPTURE: "fixture-parent-value", ORDINARY_VARIABLE: "canary",
  };
  const launchWith = (overrides, ...args) => spawnSync(process.execPath, [cli, "--cwd", repo, "--scope", "working-tree",
    "--expected-fingerprint", pinned.fingerprint, "--model", "fixture-model", "--timeout-ms", "15000",
    ...args], {
    encoding: "utf8", timeout: 20000,
    env: { PATH: process.env.PATH, TMPDIR: directory, HOME: home, CURSOR_CONFIG_DIR: config, CURSOR_DATA_DIR: data, CURSOR_API_KEY: "fixture-cursor",
      JIG_CURSOR_BIN: stub, ...foreign, ...overrides },
  });
  const launch = (...args) => launchWith({}, ...args);
  // The default invocation and stub support the previous text transport, so
  // this regression comparison reaches the provider on either adapter.
  const launched = launch();
  assert.equal(launched.status, 0, launched.stderr);
  const observed = JSON.parse(launched.stdout.split("\n").find(line => line.startsWith("{")));
  assert.match(observed.evidence, /\+review this change/);
  await t.test("private configuration overrides an unrestricted host", () => {
    assert.equal(observed.config.sandbox.mode, "enabled");
    assert.equal(observed.config.approvalMode, "allowlist");
    assert.equal(observed.config.sandbox.readBoundary, "workspace");
    assert.equal(observed.sandboxFile, null);
    assert.deepEqual(observed.config.permissions.allow, []);
    assert.notEqual(observed.env.HOME, home);
    assert.notEqual(observed.env.CURSOR_CONFIG_DIR, config);
    assert.notEqual(observed.env.CURSOR_DATA_DIR, data);
    assert.deepEqual(observed.directoryModes.map(mode => mode & 0o077), [0, 0, 0, 0]);
    assert.equal(observed.configMode & 0o077, 0);
    for (const rule of ["Shell(*)", "Write(**)", "Read(**/.env*)", `Read(${path.join(home, ".ssh")}/**)`, `Read(${config}/**)`]) {
      assert.ok(observed.config.permissions.deny.includes(rule), rule);
    }
  });
  await t.test("ambient MCP servers are absent and MCP tools are denied", () => {
    assert.deepEqual(observed.mcp.mcpServers, {});
    assert.ok(observed.config.permissions.deny.includes("Mcp(*:*)"));
    assert.equal(observed.seesParentMcp, false);
    assert.ok(!observed.args.some(arg => ["--approve-mcps", "--force", "--yolo"].includes(arg)));
  });
  await t.test("the working directory and workspace roots expose only private evidence", () => {
    assert.notEqual(observed.cwd, repo);
    assert.notEqual(observed.workspace, repo);
    assert.equal(observed.cwd, observed.workspace);
    assert.equal(observed.seesCheckout, false);
    assert.equal(observed.canReadCheckout, false);
    const directories = observed.args.filter((_, i, args) => ["--add-dir", "--workspace"].includes(args[i - 1]));
    assert.ok(directories.length > 0);
    assert.ok(directories.every(dir => path.resolve(dir) === path.resolve(observed.args[observed.args.indexOf("--workspace") + 1])));
    for (const dir of [observed.workspace, observed.env.HOME, observed.env.CURSOR_CONFIG_DIR, observed.env.CURSOR_DATA_DIR]) {
      assert.equal(existsSync(dir), false, dir);
    }
  });
  await t.test("only Cursor authentication reaches the provider", () => {
    assert.equal(observed.env.CURSOR_API_KEY, "fixture-cursor");
    assert.deepEqual(Object.keys(foreign).filter(key => observed.env[key] !== undefined), []);
    assert.doesNotMatch(JSON.stringify(observed.config), /\/outside\//);
  });
  await t.test("the successful report records the reported model and effective policy", () => {
    assert.match(launched.stdout, /Fixture review complete\./);
    assert.match(launched.stdout, /Evidence coverage: reviewer-attested; [1-9]\d*\/[1-9]\d*/);
    const metaPath = launched.stdout.match(/^Metadata: (.+)$/m)?.[1];
    assert.ok(metaPath, "the report identifies the metadata artifact");
    const metadata = JSON.parse(readFileSync(metaPath));
    assert.equal(metadata.model, "fixture-actual-model");
    assert.equal(metadata.requestedModel, "fixture-model");
    assert.equal(metadata.approvalMode, "allowlist");
    assert.equal(metadata.sandboxMode, "enabled");
    assert.equal(metadata.confinement, "restricted");
  });
  await t.test("explicit host mode reports the borrowed policy and keeps MCP disabled", () => {
    const hostMetaFile = path.join(directory, "host.meta.json");
    const xdg = path.join(directory, "config");
    mkdirSync(path.join(xdg, "cursor"), { recursive: true });
    writeFileSync(path.join(xdg, "cursor/cli-config.json"), JSON.stringify(ambient));
    const userSandbox = { readBoundary: "workspace", networkPolicyStrict: true,
      networkPolicy: { default: "deny", allow: ["ci.example.invalid"], deny: ["other.example.invalid"] } };
    writeFileSync(path.join(config, "sandbox.json"), JSON.stringify(userSandbox));
    const optOut = launchWith({ CURSOR_CONFIG_DIR: "", XDG_CONFIG_HOME: xdg, CURSOR_AUTH_TOKEN: "selected-account" },
      "--file-access", "host", "--meta-file", hostMetaFile);
    assert.equal(optOut.status, 0, optOut.stderr);
    assert.match(optOut.stdout, /unconfined/i);
    const host = JSON.parse(optOut.stdout.split("\n").find(line => line.startsWith("{")));
    const hostMetadata = JSON.parse(readFileSync(hostMetaFile));
    assert.equal(hostMetadata.confinement, "unconfined");
    assert.equal(hostMetadata.approvalMode, "unrestricted");
    assert.equal(hostMetadata.sandboxMode, "disabled");
    assert.equal(host.config.approvalMode, "unrestricted");
    assert.equal(host.env.CURSOR_AUTH_TOKEN, "selected-account");
    assert.equal(host.env.CURSOR_API_KEY, undefined);
    assert.equal(host.config.sandbox.mode, "disabled");
    assert.equal(host.config.sandbox.networkAccess, "user_config_only");
    assert.deepEqual(host.config.sandbox.networkAllowlist, ["ci.example.invalid"]);
    assert.deepEqual(host.sandboxFile, userSandbox);
    assert.equal(host.config.sandbox.readBoundary, undefined, "leave this setting to the native sandbox file");
    assert.deepEqual(host.config.permissions.allow, ["Shell(*)", `Write(${repo}/src/**)`, `Read(${home}/notes)`, "Mcp(*:*)"]);
    assert.deepEqual(host.config.permissions.deny, [`Read(${home}/.ssh/**)`, `Write(${repo}/internal/**)`, "Read(/etc/hosts)", "Mcp(*:*)"]);
    assert.equal(host.seesParentMcp, false);
    assert.equal(host.seesCheckout, false);
    assert.equal(host.canReadCheckout, true);
    for (const key of Object.keys(foreign)) assert.equal(host.env[key], undefined, key);
    rmSync(path.join(config, "sandbox.json"));
  });
  await t.test("host read denies follow tracked and untracked sources into patch pages", async () => {
    const profile = path.join(directory, "read-policy");
    mkdirSync(profile);
    writeFileSync(path.join(profile, "cli-config.json"), JSON.stringify({permissions: { deny: ["Read(.env)", "Read(keys/**)"] }}));
    writeFileSync(path.join(repo, ".env"), "staged-synthetic-value\n");
    git("add", ".env");
    writeFileSync(path.join(repo, ".env"), "unstaged-synthetic-value\n");
    mkdirSync(path.join(repo, "keys"));
    writeFileSync(path.join(repo, "keys", "example"), "untracked-synthetic-value\n");
    const snapshot = await captureFingerprint({ cwd: repo, scope: "working-tree" });
    const guarded = spawnSync(process.execPath, [cli, "--cwd", repo, "--scope", "working-tree", "--model", "fixture",
      "--expected-fingerprint", snapshot.fingerprint, "--file-access", "host"], { encoding: "utf8",
      env: { PATH: process.env.PATH, TMPDIR: directory, HOME: home, CURSOR_CONFIG_DIR: profile, CURSOR_API_KEY: "fixture", JIG_CURSOR_BIN: stub } });
    assert.equal(guarded.status, 0, guarded.stderr);
    assert.match(guarded.stdout, /review this change/);
    assert.match(guarded.stdout, /coverage: limited/);
    assert.doesNotMatch(guarded.stdout, /(?:staged|untracked)-synthetic-value/);
    git("rm", "-qf", ".env");
    rmSync(path.join(repo, "keys"), { recursive: true });
    const matchesStableFailure = error => failureResult(error).retryable === false && /host read deny/.test(error.message);
    await assert.rejects(resolveCursorPolicy(directory, repo, {fileAccess: "host", inputs: [path.join(repo,".env")]},
      { HOME: home, CURSOR_CONFIG_DIR: profile }), matchesStableFailure);
  });
  await t.test("overlapping credential roots and workspace configuration fail before launch with a stable outcome", async () => {
    const alias = path.join(directory, "alias");
    symlinkSync(repo, alias);
    await assert.rejects(resolveCursorPolicy(directory, repo, {}, { HOME: home, CODEX_HOME: path.join(alias, "missing", "accounts") }),
      error => failureResult(error).retryable === false && /credential files/.test(error.message));
    await assert.rejects(resolveCursorPolicy(directory, repo, { inputs: [path.join(home, ".ssh", "fixture.log")] }, { HOME: home }),
      error => failureResult(error).retryable === false && /Cannot stage/.test(error.message));
    assert.throws(() => assertIndependentWorkspace(repo, repo), error => failureResult(error).retryable === false);
    const tmp = path.join(directory, "configured-tmp");
    mkdirSync(path.join(tmp, ".cursor"), { recursive: true });
    writeFileSync(path.join(tmp, ".cursor", "hooks.json"), "{}");
    assert.throws(() => assertIndependentWorkspace(tmp, repo), error => failureResult(error).retryable === false);
  });
  await t.test("host mode rejects an ambiguous path rule before supplying the assignment", () => {
    const ambiguous = path.join(directory, "ambiguous-profile");
    mkdirSync(ambiguous);
    writeFileSync(path.join(ambiguous, "cli-config.json"), JSON.stringify({ permissions: { deny: ["Read(**/*.key)"] } }));
    const result = launchWith({ CURSOR_CONFIG_DIR: ambiguous }, "--file-access", "host");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Cannot preserve a relative Cursor host file permission/);
    assert.doesNotMatch(result.stdout, /Fixture review complete/);
  });
  await t.test("host policy checks the physical brief selected by the caller", () => {
    const profile = path.join(directory, "brief-profile");
    const notes = path.join(directory, "notes");
    mkdirSync(profile);
    mkdirSync(path.join(notes, "subdir"), { recursive: true });
    const file = path.join(notes, "brief.json");
    writeFileSync(file, JSON.stringify({ goal: "Review this scope", requirements: [], constraints: [], nonGoals: [], unknowns: [] }));
    const alias = path.join(directory, "notes-link");
    symlinkSync(path.join(notes, "subdir"), alias);
    const raw = alias + "/../brief.json";
    const run = deny => {
      writeFileSync(path.join(profile, "cli-config.json"), JSON.stringify({ permissions: { deny } }));
      return launchWith({ CURSOR_CONFIG_DIR: profile }, "--file-access", "host", "--task-brief", raw, "--task-brief-hash", readBrief(file).hash);
    };
    const denied = run([`Read(${notes}/**)`]);
    assert.match(denied.stderr, /host read deny/);
    assert.equal(denied.status, 1);
    const allowed = run([]);
    assert.equal(allowed.status, 0, allowed.stderr);
  });
  await t.test("a standalone sandbox policy survives relocation or fails before launch", () => {
    const emptyProfile = path.join(directory, "no-cli-config");
    const sandboxFile = path.join(config, "sandbox.json");
    const run = () => launchWith({ CURSOR_CONFIG_DIR: "", XDG_CONFIG_HOME: emptyProfile }, "--file-access", "host");
    try {
      const selected = { readBoundary: "workspace", networkPolicy: { default: "deny" } };
      writeFileSync(sandboxFile, JSON.stringify(selected));
      const result = run();
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout.split("\n").find(line => line.startsWith("{"))).sandboxFile, selected);
      for (const unsupported of [{ debugOutputDir: "relative" }, { futurePolicy: true }]) {
        writeFileSync(sandboxFile, JSON.stringify(unsupported));
        const rejected = run();
        assert.equal(rejected.status, 1);
        assert.match(rejected.stderr, /Cannot preserve.*sandbox.json/);
        assert.doesNotMatch(rejected.stdout, /Fixture review complete/);
      }
    } finally { rmSync(sandboxFile, { force: true }); }
  });
  await t.test("isolated host reviews honor a relative selected profile and fail closed if it disappears", async () => {
    const copy = path.join(directory, "copies", "repo");
    mkdirSync(copy, { recursive: true });
    const selected = path.join(directory, "selected-profile");
    mkdirSync(selected);
    const file = path.join(selected, "cli-config.json");
    writeFileSync(file, JSON.stringify({ permissions: { deny: ["Read(value.txt)"] } }));
    const resolve = () => resolveCursorPolicy(path.join(directory, "private"), copy,
      { fileAccess: "host", sourceRepository: repo }, { HOME: home, CURSOR_CONFIG_DIR: "../selected-profile" });
    await assert.rejects(resolve(), error => error.retryable === false && /host read deny/.test(error.message));
    rmSync(file);
    await assert.rejects(resolve(), error => error.retryable === false && /selected Cursor profile/.test(error.message));
  });
  await t.test("workspace-only host evidence admits external inputs only within the selected read paths", async () => {
    const sandboxFile = path.join(config, "sandbox.json");
    const policy = { readBoundary: "workspace", additionalReadPaths: ["logs", "~/notes"] };
    const resolveFor = input => resolveCursorPolicy(path.join(directory, "private"), repo,
      { fileAccess: "host", inputs: [input] }, { HOME: home });
    try {
      writeFileSync(sandboxFile, JSON.stringify(policy));
      const projection = await resolveFor(path.join(home, "logs", "check.log"));
      const { userSandbox } = projection;
      assert.deepEqual(userSandbox.additionalReadPaths, [path.join(home, "logs"), path.join(home, "notes")]);
      const privateDir = path.join(directory, "policy-copy");
      mkdirSync(privateDir);
      const verify = writeCursorPolicy(privateDir, projection);
      verify();
      writeFileSync(path.join(privateDir, "sandbox.json"), "{}");
      assert.throws(verify, /changed the pinned review policy/);
      await assert.rejects(resolveFor(path.join(directory, "other.log")), error => error.retryable === false && /workspace read boundary/.test(error.message));
    } finally { rmSync(sandboxFile, { force: true }); }
  });
  await t.test("linked worktree evidence respects denies on the index and shared objects", async () => {
    const linked = path.join(directory, "linked");
    git("worktree", "add", "-q", "--detach", linked);
    const profile = path.join(directory, "linked-profile");
    mkdirSync(profile);
    const check = deny => {
      writeFileSync(path.join(profile, "cli-config.json"), JSON.stringify({ permissions: { deny: [`Read(${deny})`] } }));
      return resolveCursorPolicy(path.join(directory, "private"), linked, { fileAccess: "host" }, { HOME: home, CURSOR_CONFIG_DIR: profile });
    };
    const directoryOf = flag => execFileSync("git", ["rev-parse", "--path-format=absolute", flag], { cwd: linked, encoding: "utf8" }).trimEnd();
    for (const file of [path.join(directoryOf("--git-dir"), "index"), path.join(directoryOf("--git-common-dir"), "objects/**")]) {
      await assert.rejects(check(file), error => error.retryable === false && /host read deny/.test(error.message));
    }
    await check(path.join(directory, "unrelated"));
    const shared = path.join(directory, "shared");
    execFileSync("git", ["clone", "-q", "--shared", repo, shared]);
    writeFileSync(path.join(profile, "cli-config.json"), JSON.stringify({ permissions: { deny: [`Read(${repo}/.git/objects/**)`] } }));
    await assert.rejects(resolveCursorPolicy(path.join(directory, "private"), shared, { fileAccess: "host" },
      { HOME: home, CURSOR_CONFIG_DIR: profile }), /host read deny/);
  });
  await t.test("cloud credential locations protect original and copied trees, and staged inputs", async () => {
    const copy = path.join(directory, "isolated");
    mkdirSync(copy);
    const options = { sourceRepository: repo };
    const input = path.join(directory, "outside-cloud.json");
    for (const [name, value] of Object.entries({
      GOOGLE_APPLICATION_CREDENTIALS: path.join(repo, "cloud.json"),
      AWS_SHARED_CREDENTIALS_FILE: path.relative(process.cwd(), path.join(repo, "account.ini")),
      KUBECONFIG: [input, "", path.join(copy, "private.yaml")].join(path.delimiter),
    })) {
      await assert.rejects(resolveCursorPolicy(directory, copy, options, { HOME: home, [name]: value }),
        error => error.retryable === false && /credential files/.test(error.message));
    }
    await assert.rejects(resolveCursorPolicy(directory, copy, { ...options, inputs: [input] },
      { HOME: home, KUBECONFIG: ["", input, ""].join(path.delimiter) }), /Cannot stage a credential file/);
    await resolveCursorPolicy(directory, copy, options, { HOME: home, KUBECONFIG: ["", input, ""].join(path.delimiter) });
  });
  await t.test("a PATH wrapper cannot borrow the selected file login", () => {
    const wrapper = path.join(directory, "cursor-agent");
    symlinkSync(stub, wrapper);
    writeFileSync(path.join(config, "auth.json"), JSON.stringify({ accessToken: "synthetic-saved-grant" }));
    const xdg = path.join(home, ".config");
    mkdirSync(path.join(xdg, "cursor"), { recursive: true });
    writeFileSync(path.join(xdg, "cursor/auth.json"), JSON.stringify({ accessToken: "synthetic-saved-grant" }));
    const result = launchWith({ JIG_CURSOR_BIN: undefined, CURSOR_API_KEY: "", AGENT_CLI_CREDENTIAL_STORE: "file",
      XDG_CONFIG_HOME: xdg, PATH: directory + path.delimiter + process.env.PATH });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /authentication required/);
    assert.doesNotMatch(result.stdout, /Fixture review complete/);
  });
  await t.test("explicit executables resolve against the original repository and PATH", () => {
    for (const override of [path.relative(repo, stub), path.basename(stub)]) {
      const launched = launchWith({ JIG_CURSOR_BIN: override, PATH: directory + path.delimiter + process.env.PATH });
      assert.equal(launched.status, 0, launched.stderr);
      assert.match(launched.stdout, /Cursor reviewer: restricted/);
    }
  });
  await t.test("only an explicit host wrapper can delegate through the operator's external bin directory", () => {
    const bin = path.join(home, ".local/bin");
    mkdirSync(bin, { recursive: true, mode: 0o700 });
    symlinkSync(stub, path.join(bin, "jig-fixture-cursor-agent"));
    const wrapper = path.join(directory, "cursor-wrapper");
    writeFileSync(wrapper, '#!/bin/sh\nexec jig-fixture-cursor-agent "$@"\n', { mode: 0o700 });
    const settings = { JIG_CURSOR_BIN: wrapper, PATH: [".", repo, bin, "/usr/bin", "/bin"].join(path.delimiter) };
    const host = launchWith(settings, "--file-access", "host");
    assert.equal(host.status, 0, host.stderr);
    const dirs = JSON.parse(host.stdout.split("\n").find(line => line.startsWith("{"))).env.PATH.split(path.delimiter);
    assert.ok(dirs.includes(bin));
    assert.ok(!dirs.includes(".") && !dirs.includes(repo));
    const restricted = launchWith(settings);
    assert.notEqual(restricted.status, 0);
    assert.doesNotMatch(restricted.stdout, /Fixture review complete/);
  });
  await t.test("a custom executable without an explicit credential never starts", () => {

    const result = launchWith({ CURSOR_API_KEY: "" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /authentication required for private configuration/);
    assert.doesNotMatch(result.stdout, /Fixture review complete/);
  });
  assert.deepEqual(JSON.parse(readFileSync(path.join(config, "cli-config.json"))), ambient);
});

test("Cursor borrows only the selected account and bounds native credential lookup", async t => {
  const home = mkdtempSync(path.join(tmpdir(), "jig-cursor-auth-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(path.join(home, ".cursor"));
  writeFileSync(path.join(home, ".cursor", "auth.json"), JSON.stringify({ accessToken: "file-account" }));
  const env = { HOME: home };
  const never = () => assert.fail("unexpected Keychain lookup");
  assert.deepEqual(await cursorAuthentication({ ...env, CURSOR_API_KEY: "key", CURSOR_AUTH_TOKEN: "token" }, false),
    { CURSOR_AUTH_TOKEN: "token" });
  assert.deepEqual(await cursorAuthentication({ ...env, AGENT_CLI_CREDENTIAL_STORE: "file" }, true, { platform: "darwin", lookup: never }),
    { CURSOR_AUTH_TOKEN: "file-account" });
  await assert.rejects(cursorAuthentication({ ...env, AGENT_CLI_CREDENTIAL_STORE: "memory" }, true, { platform: "darwin", lookup: never }),
    /authentication required/);
  const missingItem = Object.assign(new Error("item missing"), { exitCode: 44 });
  const services = [];
  const keychain = async (_command, args) => {
    const name = args[args.indexOf("-s") + 1];
    services.push(name);
    if (name === "cursor-access-token") throw missingItem;
    return { stdout: Buffer.from("keychain-account") };
  };
  assert.deepEqual(await cursorAuthentication(env, true, { platform: "darwin", lookup: keychain }), { CURSOR_API_KEY: "keychain-account" });
  assert.deepEqual(services, ["cursor-access-token", "cursor-api-key"]);
  await assert.rejects(cursorAuthentication(env, true, { platform: "darwin", lookup: async () => { throw missingItem; } }), /authentication required/);
  const lookupTimeout = async () => { throw Object.assign(new Error("lookup timed out"), { timedOut: true }); };
  await assert.rejects(cursorAuthentication(env, true, { platform: "darwin", lookup: lookupTimeout }), error => {
    assert.equal(error.timedOut, true);
    assert.match(error.message, /authentication timed out/);
    assert.equal(failureResult(error).execution, undefined);
    return true;
  });
  const controller = new AbortController();
  const deadlineAt = Date.now() + 250;
  await assert.rejects(cursorAuthentication(env, true, { platform: "darwin", deadlineAt, signal: controller.signal,
    lookup(_command, _args, { signal, timeoutMs }) {
      assert.ok(timeoutMs > 0 && timeoutMs <= 250);
      assert.equal(signal, controller.signal);
      return new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        controller.abort(new Error("cancelled by caller"));
      });
    },
  }), /cancelled by caller/);
  await assert.rejects(cursorAuthentication(env, true, { platform: "darwin", deadlineAt: Date.now() - 1, lookup: never }),
    error => error.timedOut === true);
});


test("Linux compatibility directories are checked with every runtime directory grant", t => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "jig-linux-mounts-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lib = path.join(root, "lib");
  const bin = path.join(root, "bin");
  const usrBin = path.join(root, "usr", "bin");
  const home = path.join(root, "home");
  mkdirSync(lib);
  mkdirSync(usrBin, { recursive: true });
  symlinkSync(usrBin, bin);
  const plan = repo => runtimeDirectoryAccess([usrBin], [bin, lib], [repo], home);
  assert.throws(() => plan(path.join(lib, "source")), /checkout or home overlaps/);
  assert.throws(() => plan(path.join(usrBin, "source")), /checkout or home overlaps/);
  assert.deepEqual(plan(path.join(root, "source")), { directories: [usrBin, lib], symlinks: ["--symlink", usrBin, bin] });
});
