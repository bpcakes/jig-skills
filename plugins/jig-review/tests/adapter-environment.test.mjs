import { providerFixtureUrl } from "./fixtures/cursor-process.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { captureFingerprint } from "../skills/panel-review/scripts/scope-fingerprint.mjs";
import { assertScopeMatchesFingerprint } from "../skills/panel-review/scripts/adapter-runtime.mjs";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
function repository(directory, name) {
  const root = path.join(directory, name); mkdirSync(root);
  git(root, "init", "-q"); git(root, "config", "user.name", "Test"); git(root, "config", "user.email", "test@example.invalid");
  writeFileSync(path.join(root, "value.txt"), `${name}_BASE\n`); git(root, "add", "."); git(root, "commit", "-qm", "base");
  writeFileSync(path.join(root, "value.txt"), `${name}_STAGED\n`); git(root, "add", ".");
  writeFileSync(path.join(root, "value.txt"), `${name}_WORKTREE\n`);
  return root;
}
for (const provider of ["claude", "cursor", "antigravity"]) for (const redirect of ["repository", "index", "pathspecs"]) {
  test(`${provider} evidence and provider Git commands ignore inherited ${redirect} redirection`, async t => {
    const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), "jig-adapter-env-")));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const requested = repository(directory, "REQUESTED"), other = repository(directory, "UNRELATED_SECRET");
    // An adapter removes old evidence from its temporary directory when it
    // starts; a test must not do that to the developer's.
    const temporary = path.join(directory, "tmp"); mkdirSync(temporary);
    const excludePaths = redirect === "pathspecs" ? ["excluded.txt"] : [];
    if (excludePaths.length) { writeFileSync(path.join(requested, "excluded.txt"), "EXCLUDED_SYNTHETIC_CONTENT\n"); git(requested, "add", "excluded.txt"); }
    const fingerprint = await captureFingerprint({ cwd: requested, scope: "working-tree", excludePaths });
    const alternate = path.join(directory, "alternate-index");
    execFileSync("git", ["read-tree", "HEAD"], { cwd: requested, env: { ...process.env, GIT_INDEX_FILE: alternate } });
    const fake = path.join(directory, "provider.mjs"), capture = path.join(directory, "capture.json");
    writeFileSync(fake, `#!${process.execPath}
import { spawnSync } from 'node:child_process';
import { readEvidence, sendReport, withCoverage } from ${JSON.stringify(providerFixtureUrl)};
process.stdin.resume();
const args = process.argv.slice(2);
const settings = args.includes('--settings') ? JSON.parse(args[args.indexOf('--settings') + 1]) : null;
const directory = args.includes('--add-dir') ? args[args.indexOf('--add-dir') + 1] : process.cwd();
const evidence = readEvidence(directory);
const repoArgs = settings ? ['-C', settings.permissions.allow[0].slice('read_file('.length, -1)] : [];
const git = (...args) => spawnSync('git', [...repoArgs, ...args], { encoding: 'utf8' });
const root = git('rev-parse', '--show-toplevel');
const observation = JSON.stringify({
  evidence: evidence.text, root: root.status === 0 ? root.stdout.trim() : null,
  staged: git('diff', '--cached').stdout, gitDir: process.env.GIT_DIR, user: process.env.USER, login: process.env.LOGNAME,
  index: process.env.GIT_INDEX_FILE, configCount: process.env.GIT_CONFIG_COUNT,
  claudeKey: process.env.ANTHROPIC_API_KEY, cursorKey: process.env.CURSOR_API_KEY,
  googleKey: process.env.GEMINI_API_KEY, fixtureVariable: process.env.JIG_TEST_CAPTURE, unknownCredential: process.env.FIXTURE_DATABASE_TOKEN
});
sendReport(${JSON.stringify(provider)}, withCoverage(observation, evidence.reviewed));
`);
    chmodSync(fake, 0o755);
    const cli = fileURLToPath(new URL(`../skills/panel-review/scripts/${provider}-review.mjs`, import.meta.url));
    const result = spawnSync(process.execPath, [cli, "--cwd", requested, "--scope", "working-tree", "--expected-fingerprint", fingerprint.fingerprint, "--timeout-ms", "15000", ...excludePaths.flatMap(p => ["--exclude-path", p])], {
      env: { ...process.env, USER: "fixture-account", LOGNAME: "fixture-login", TMPDIR: temporary, [`JIG_${provider.toUpperCase()}_BIN`]: fake, JIG_TEST_CAPTURE: capture, FIXTURE_DATABASE_TOKEN: "fixture-database", GEMINI_API_KEY: "fixture-gemini-key", ANTHROPIC_API_KEY: "fixture-claude-key", CURSOR_API_KEY: "fixture-cursor-key", CURSOR_AUTH_TOKEN: "",
        ...(redirect === "pathspecs" ? { GIT_LITERAL_PATHSPECS: "1", GIT_GLOB_PATHSPECS: "1", GIT_NOGLOB_PATHSPECS: "1", GIT_ICASE_PATHSPECS: "1" } : { GIT_INDEX_FILE: redirect === "index" ? alternate : path.join(other, ".git/index") }),
        ...(redirect === "repository" ? { GIT_DIR: path.join(other, ".git"), GIT_WORK_TREE: other } : {}),
        GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.filemode", GIT_CONFIG_VALUE_0: "false" },
      encoding: "utf8", timeout: 20000,
    });
    assert.equal(result.status, 0, result.stderr);
    const observed = JSON.parse(result.stdout.split("\n").find(line => line.startsWith("{")));
    assert.equal(observed.user, "fixture-account");
    assert.equal(observed.login, "fixture-login");
    assert.equal(observed.unknownCredential, undefined, "unrelated database credential reached provider");
    if (provider === "cursor") {
      assert.equal(observed.root, null);
    } else {
      assert.equal(realpathSync(observed.root), requested);
      assert.match(observed.staged, /REQUESTED_STAGED/);
    }
    assert.equal(observed.claudeKey, provider === "claude" ? "fixture-claude-key" : undefined);
    assert.equal(observed.cursorKey, provider === "cursor" ? "fixture-cursor-key" : undefined);
    assert.equal(observed.googleKey, provider === "antigravity" ? "fixture-gemini-key" : undefined);
    assert.match(observed.evidence, /REQUESTED_WORKTREE/);
    assert.match(observed.evidence, /REQUESTED_STAGED/);
    assert.doesNotMatch(observed.evidence, /UNRELATED_SECRET/);
    assert.doesNotMatch(observed.evidence, /EXCLUDED_SYNTHETIC_CONTENT/);
    assert.equal(observed.gitDir, undefined); assert.equal(observed.index, undefined); assert.equal(observed.configCount, undefined);
    assert.equal(observed.fixtureVariable, undefined);
    assert.equal((await captureFingerprint({ cwd: requested, scope: "working-tree", excludePaths })).fingerprint, fingerprint.fingerprint);
  });
}
test("evidence metadata must match every pinned scope field", () => {
  const scope = { repoRoot: realpathSync(os.tmpdir()), scope: "branch", headOid: "head", baseOid: "base", mergeBaseOid: "merge", includeWorkingTree: true, excludePaths: ["excluded"] };
  const pinned = { ...scope, complete: true };
  assert.doesNotThrow(() => assertScopeMatchesFingerprint(scope, pinned));
  for (const field of ["scope", "headOid", "baseOid", "mergeBaseOid", "includeWorkingTree", "excludePaths"]) {
    assert.throws(() => assertScopeMatchesFingerprint(scope, { ...pinned, [field]: null }), /does not match/);
  }
  assert.throws(() => assertScopeMatchesFingerprint(scope, { ...pinned, repoRoot: process.cwd() }), /does not match/);
  assert.throws(() => assertScopeMatchesFingerprint(scope, { ...pinned, complete: false, issues: ["unavailable submodule"] }), error => error.code === "CAPTURE_INCOMPLETE" && !error.scopeChanged && /unavailable submodule/.test(error.message));
  const committedOnly = { ...scope, includeWorkingTree: false };
  assert.doesNotThrow(() => assertScopeMatchesFingerprint(committedOnly, { ...committedOnly, complete: true, checkoutClean: true }));
  assert.throws(() => assertScopeMatchesFingerprint(committedOnly, { ...committedOnly, complete: true, checkoutClean: false }), /clean checkout/);
  assert.throws(() => assertScopeMatchesFingerprint(committedOnly, { ...committedOnly, complete: true }), /clean checkout/);
});

for (const provider of ["claude", "cursor", "antigravity"]) test(`${provider} rejects an unavailable submodule as incomplete capture, without launching the provider`, async t => {
  const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), "jig-partial-adapter-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const root = repository(directory, "requested");
  const temporary = path.join(directory, "tmp"); mkdirSync(temporary);
  writeFileSync(path.join(root, ".gitmodules"), '[submodule "module"]\n\tpath = module\n\turl = https://example.invalid/module.git\n');
  git(root, "add", ".gitmodules");
  git(root, "update-index", "--add", "--cacheinfo", `160000,${git(root, "rev-parse", "HEAD")},module`);
  mkdirSync(path.join(root, "module"));
  git(root, "config", "submodule.module.url", "https://example.invalid/module.git");
  const fingerprint = await captureFingerprint({ cwd: root, scope: "working-tree" });
  assert.equal(fingerprint.complete, false); assert.ok(fingerprint.issues.length);
  const fake = path.join(directory, "provider"), marker = path.join(directory, "executed");
  writeFileSync(fake, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)},'unexpected');\n`); chmodSync(fake, 0o755);
  const cli = fileURLToPath(new URL(`../skills/panel-review/scripts/${provider}-review.mjs`, import.meta.url));
  const result = spawnSync(process.execPath, [cli, "--cwd", root, "--scope", "working-tree", "--expected-fingerprint", fingerprint.fingerprint], {
    env: { ...process.env, TMPDIR: temporary, [`JIG_${provider.toUpperCase()}_BIN`]: fake }, encoding: "utf8", timeout: 15000,
  });
  assert.equal(result.status, 1, result.stderr); assert.match(result.stderr, /CAPTURE_INCOMPLETE/);
  assert.match(result.stderr, /module/); assert.doesNotMatch(result.stderr, /scope.*changed|does not match/);
  assert.equal(existsSync(marker), false); assert.equal(result.stdout, "");
});
