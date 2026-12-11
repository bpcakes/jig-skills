import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { captureFingerprint } from "../skills/panel-review/scripts/scope-fingerprint.mjs";
import { assertScopeMatchesFingerprint, runAdapterSession } from "../skills/panel-review/scripts/adapter-runtime.mjs";
import { gitText } from "../skills/panel-review/scripts/git-runtime.mjs";
import { ReviewEvidence } from "../skills/panel-review/scripts/review-evidence.mjs";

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
    const fake = path.join(directory, "provider"), capture = path.join(directory, "capture.json");
    writeFileSync(fake, `#!${process.execPath}
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process');
(async()=>{
let input='';for await(const chunk of process.stdin)input+=chunk;
// Antigravity starts in the private directory and reaches the repository only by its read rule.
const args=process.argv.slice(2), at=args.indexOf('--add-dir'), st=args.indexOf('--settings'), dir=at>=0?args[at+1]:st>=0?process.cwd():null;
const repo=st<0?[]:['-C',JSON.parse(args[st+1]).permissions.allow[0].slice('read_file('.length,-1)];
const pages=dir?fs.readdirSync(dir).filter(n=>n.endsWith('.md')).map(n=>fs.readFileSync(path.join(dir,n),'utf8')).join('\\n'):'';
fs.writeFileSync(process.env.JIG_TEST_CAPTURE,JSON.stringify({evidence:input+'\\n'+pages,root:cp.execFileSync('git',[...repo,'rev-parse','--show-toplevel'],{encoding:'utf8'}).trim(),staged:cp.execFileSync('git',[...repo,'diff','--cached'],{encoding:'utf8'}),gitDir:process.env.GIT_DIR,index:process.env.GIT_INDEX_FILE,configCount:process.env.GIT_CONFIG_COUNT,credential:process.env.ANTHROPIC_API_KEY}));
console.log(${JSON.stringify({ claude: JSON.stringify({ result: 'No findings.' }), antigravity: JSON.stringify({ status: 'SUCCESS', response: 'No findings.' }) }[provider] ?? 'No findings.')});
})();
`);
    chmodSync(fake, 0o755);
    const cli = fileURLToPath(new URL(`../skills/panel-review/scripts/${provider}-review.mjs`, import.meta.url));
    const result = spawnSync(process.execPath, [cli, "--cwd", requested, "--scope", "working-tree", "--expected-fingerprint", fingerprint.fingerprint, "--timeout-ms", "15000", ...excludePaths.flatMap(p => ["--exclude-path", p])], {
      env: { ...process.env, TMPDIR: temporary, [`JIG_${provider.toUpperCase()}_BIN`]: fake, JIG_TEST_CAPTURE: capture, ANTHROPIC_API_KEY: "synthetic-test-credential",
        ...(redirect === "pathspecs" ? { GIT_LITERAL_PATHSPECS: "1", GIT_GLOB_PATHSPECS: "1", GIT_NOGLOB_PATHSPECS: "1", GIT_ICASE_PATHSPECS: "1" } : { GIT_INDEX_FILE: redirect === "index" ? alternate : path.join(other, ".git/index") }),
        ...(redirect === "repository" ? { GIT_DIR: path.join(other, ".git"), GIT_WORK_TREE: other } : {}),
        GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.filemode", GIT_CONFIG_VALUE_0: "false" },
      encoding: "utf8", timeout: 20000,
    });
    assert.equal(result.status, 0, result.stderr);
    const observed = JSON.parse(readFileSync(capture, "utf8"));
    assert.equal(realpathSync(observed.root), requested);
    assert.match(observed.evidence, /REQUESTED_WORKTREE/);
    assert.match(observed.evidence, /REQUESTED_STAGED/);
    assert.doesNotMatch(observed.evidence, /UNRELATED_SECRET/);
    assert.doesNotMatch(observed.evidence, /EXCLUDED_SYNTHETIC_CONTENT/);
    assert.match(observed.staged, /REQUESTED_STAGED/);
    assert.equal(observed.gitDir, undefined); assert.equal(observed.index, undefined); assert.equal(observed.configCount, undefined);
    assert.equal(observed.credential, "synthetic-test-credential");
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

test("adapter-runtime can be imported from stdin without an argv[1] file", () => {
  const runtimeUrl = new URL("../skills/panel-review/scripts/adapter-runtime.mjs", import.meta.url).href;
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-"],
    {
      input: `import { providerTimeout } from ${JSON.stringify(runtimeUrl)}; console.log(typeof providerTimeout);\n`,
      encoding: "utf8",
      timeout: 15000,
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "function");
});

test("runAdapterSession validates inputs, prevents duplicate transcripts, awaits async readers, and preserves primary errors", async (t) => {
  const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), "jig-session-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const root = repository(directory, "repo");
  const { fingerprint } = await captureFingerprint({ cwd: root, scope: "working-tree" });

  await assert.rejects(runAdapterSession({ label: "Test", options: null, execute: async () => "ok" }), /Test review requires an expected scope fingerprint/);
  await assert.rejects(runAdapterSession({ label: "Test", options: { expectedFingerprint: "not-hex" }, execute: async () => "ok" }), /64-character hexadecimal/);
  await assert.rejects(runAdapterSession({ label: "Test", options: { expectedFingerprint: fingerprint, timeoutMs: 0 }, execute: async () => "ok" }), /--timeout-ms/);

  // Uppercase fingerprint survives default/custom normalizeOptions, omitted timeoutMs gets a default, and async getReport runs before cleanup.
  let evidenceDir;
  let observedTimeout;
  let observedFingerprint;
  const report = await runAdapterSession({
    label: "Test",
    options: { cwd: root, scope: "working-tree", expectedFingerprint: fingerprint.toUpperCase() },
    normalizeOptions: () => ({ expectedFingerprint: "" }),
    execute: async ({ options, evidence, startTranscript }) => {
      observedTimeout = options.timeoutMs;
      observedFingerprint = options.expectedFingerprint;
      evidenceDir = evidence.directory;
      startTranscript("claude", "final-output");
      assert.throws(() => startTranscript("claude", "final-output"), /already been started/);
      return async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(existsSync(evidence.directory), true, "async reader runs before cleanup");
        return "Async report";
      };
    },
  });
  assert.equal(report, "Async report");
  assert.equal(observedTimeout, 28 * 60 * 1000);
  assert.equal(observedFingerprint, fingerprint);
  assert.equal(existsSync(evidenceDir), false);

  // A custom normalizeOptions returning an empty fingerprint cannot bypass initial verification.
  let executedMismatched = false;
  const wrongFingerprint = (fingerprint.startsWith("0") ? "F" : "0").repeat(64);
  await assert.rejects(
    runAdapterSession({
      label: "Test",
      options: { cwd: root, scope: "working-tree", expectedFingerprint: wrongFingerprint },
      normalizeOptions: () => ({ expectedFingerprint: "" }),
      execute: async () => { executedMismatched = true; return "unexpected"; },
    }),
    /review scope fingerprint changed/,
  );
  assert.equal(executedMismatched, false);

  // Caller env overrides passed to runGitCommand/gitText still pass through localGitEnvironment sanitization.
  const other = repository(directory, "other");
  const resolvedGitDir = await gitText(root, ["rev-parse", "--absolute-git-dir"], {
    env: { GIT_DIR: path.join(other, ".git"), GIT_OPTIONAL_LOCKS: "1", LC_ALL: "C" },
  });
  assert.equal(realpathSync(resolvedGitDir), realpathSync(path.join(root, ".git")));

  // A cleanup failure attaches to a primary failure instead of replacing it, and still fails a succeeding session.
  const primary = Object.assign(new Error("provider crashed"), { providerError: "boom" });
  const cleanupBoom = new Error("cleanup failed");
  await assert.rejects(
    runAdapterSession({
      label: "Test",
      options: { cwd: root, scope: "working-tree", expectedFingerprint: fingerprint, timeoutMs: 10_000 },
      cleanupEvidence: (evidence) => { evidence.cleanup(); throw cleanupBoom; },
      execute: async () => { throw primary; },
    }),
    (error) => error === primary && error.cleanupError === cleanupBoom,
  );
  await assert.rejects(
    runAdapterSession({
      label: "Test",
      options: { cwd: root, scope: "working-tree", expectedFingerprint: fingerprint, timeoutMs: 10_000 },
      cleanupEvidence: (evidence) => { evidence.cleanup(); throw cleanupBoom; },
      execute: async () => "ok",
    }),
    (error) => error === cleanupBoom,
  );

  // ReviewEvidence.cleanup detaches exit and abort listeners even if rmSync fails.
  const controller = new AbortController();
  const exitBefore = process.listenerCount("exit");
  const evidence = new ReviewEvidence({ signal: controller.signal });
  const realDir = evidence.directory;
  evidence.directory = "\0invalid";
  assert.throws(() => evidence.cleanup());
  assert.equal(process.listenerCount("exit"), exitBefore);
  rmSync(realDir, { recursive: true, force: true });
});
