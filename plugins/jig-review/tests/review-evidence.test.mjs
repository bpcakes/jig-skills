import { fixtureHostProfile, providerFixtureUrl } from "./fixtures/cursor-process.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { fixtureCursorKey, withCoverage } from "./fixtures/provider-evidence.mjs";
import { ReviewEvidence, reviewResult } from "../skills/panel-review/scripts/review-evidence.mjs";
import { buildReviewPrompt, collectReviewContext, resolveScope } from "../skills/panel-review/scripts/review-context.mjs";
import { captureFingerprint } from "../skills/panel-review/scripts/scope-fingerprint.mjs";
import { runClaudeReview } from "../skills/panel-review/scripts/claude-review.mjs";
import { runCodexReview } from "../skills/panel-review/scripts/codex-review.mjs";
import { runCursorReview } from "../skills/panel-review/scripts/cursor-review.mjs";
import { runAntigravityReview } from "../skills/panel-review/scripts/antigravity-review.mjs";
import { failureResult } from "../skills/review-fix-loop/scripts/provider-bridge.mjs";

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
}

function repository(t) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "jig-evidence-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  git(directory, "init", "-q");
  git(directory, "config", "user.name", "Test");
  git(directory, "config", "user.email", "test@example.invalid");
  return directory;
}

function store(t, options = {}) {
  const evidence = new ReviewEvidence(options);
  t.after(evidence.cleanup);
  return evidence;
}

function pages(evidence) {
  return readdirSync(evidence.directory).filter((name) => /^page-\d+\.json$/.test(name))
    .sort().map((name) => JSON.parse(readFileSync(path.join(evidence.directory, name))));
}

function sectionText(evidence, section) {
  return pages(evidence).filter((page) => page.section === section)
    .map((page) => page.textFragments.join("")).join("");
}

function aggregateFixture(t) {
  const repo = repository(t);
  writeFileSync(path.join(repo, "versions.txt"), `${"B".repeat(180_000)}\n`);
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "base");
  writeFileSync(path.join(repo, "versions.txt"), `${"S".repeat(180_000)}\n`);
  git(repo, "add", ".");
  writeFileSync(path.join(repo, "versions.txt"), `${"C".repeat(180_000)}\n`);
  for (const name of ["one.txt", "two.txt"]) writeFileSync(path.join(repo, name), "u".repeat(60_000));
  return repo;
}

test("restricted Cursor evidence omits tracked, renamed and untracked .env contents", async t => {
  const repo = repository(t);
  git(repo, "config", "color.diff", "always");
  git(repo, "config", "diff.noprefix", "true");
  mkdirSync(path.join(repo, "config"));
  const oldValues = Array.from({ length: 12 }, (_, index) => `fixture-old-value-${index}\n`).join("");
  writeFileSync(path.join(repo, "config/.env.old"), oldValues);
  writeFileSync(path.join(repo, ".env"), "fixture-previous-value\n");
  git(repo, "add", "-f", ".");
  git(repo, "commit", "-qm", "base");
  writeFileSync(path.join(repo, "a.txt"), "ordinary staged change\n");
  git(repo, "add", "a.txt");
  git(repo, "mv", "config/.env.old", "config/renamed.txt");
  writeFileSync(path.join(repo, "config/renamed.txt"), oldValues + "fixture-staged-value\n");
  git(repo, "add", "config/renamed.txt");
  writeFileSync(path.join(repo, ".env"), "fixture-modified-value\n");
  writeFileSync(path.join(repo, "config/.env.new"), "fixture-untracked-value\n");
  writeFileSync(path.join(repo, "visible.txt"), "included public change\n");
  const scope = await resolveScope({ cwd: repo, scope: "working-tree" });
  const evidence = store(t, { requireReceipts: true, omitEnvFiles: true });
  const context = await collectReviewContext(scope, { evidence });
  assert.equal(context.incomplete, true);
  assert.match(context.limitations.join(" "), /credential-file patch excluded/);
  const contents = pages(evidence).map(page => page.textFragments.join("")).join("\n") + buildReviewPrompt(scope, context);
  assert.match(contents, /ordinary staged change/);
  assert.match(contents, /included public change/);
  assert.doesNotMatch(contents, /fixture-(?:old|previous|staged|modified|untracked)-value/);
});

test("a verified empty checkout has a receipted scope page for contract review", async t => {
  const repo = repository(t);
  git(repo, "commit", "--allow-empty", "-qm", "base");
  const scope = await resolveScope({ cwd: repo, scope: "working-tree" });
  const evidence = store(t, { requireReceipts: true });
  const fingerprint = await captureFingerprint({ cwd: repo, scope: "working-tree" });
  const context = await collectReviewContext(scope, { evidence, fingerprint });
  assert.equal(context.incomplete, false);
  assert.equal(context.evidence.pageCount, 1);
  const [page] = pages(evidence);
  assert.match(page.textFragments.join(""), /Git reported no changes/);
  const report = JSON.stringify({ findings: ["The contract still requires implementation."] });
  const deliver = reviewed => reviewResult(evidence.assessReport(withCoverage(report, reviewed), context), JSON.parse);
  assert.throws(() => deliver([]), /complete valid coverage receipts/);
  assert.deepEqual(deliver([{ id: page.id, receipt: page.receipt }]), JSON.parse(report));
  for (const unverified of [{ hasChanges: true }, undefined]) {
    const empty = store(t, { requireReceipts: true }).finish(scope, { incomplete: false, limitations: [] }, unverified);
    assert.equal(empty.incomplete, true);
    assert.equal(empty.evidence.pageCount, 0);
  }
  const failedCapture = store(t, { requireReceipts: true });
  const partial = failedCapture.finish(scope, { incomplete: true, limitations: ["Git metadata unavailable"] });
  assert.equal(partial.evidence.pageCount, 0);
  assert.equal(JSON.parse(readFileSync(partial.evidence.manifestPath)).captureComplete, false);
});

test("a submodule HEAD transition with an identical tree keeps both commit IDs as receipted evidence", async t => {
  const parent = repository(t), child = repository(t);
  git(child, "commit", "--allow-empty", "-qm", "base");
  git(parent, "-c", "protocol.file.allow=always", "submodule", "add", "-q", child, "module");
  git(parent, "commit", "-qam", "register module");
  const worktree = path.join(parent, "module");
  const before = git(worktree, "rev-parse", "HEAD").toString().trim();
  git(worktree, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "move head");
  const after = git(worktree, "rev-parse", "HEAD").toString().trim();
  const options = { cwd: parent, scope: "working-tree" };
  const fingerprint = await captureFingerprint(options);
  assert.equal(fingerprint.hasChanges, true);
  const evidence = store(t, { requireReceipts: true });
  const result = await collectReviewContext(await resolveScope(options), { evidence, fingerprint });
  assert.equal(result.incomplete, false);
  assert.equal(sectionText(evidence, "Submodule module gitlink"), before + ".." + after);
  assert.equal(sectionText(evidence, "Verified empty scope"), "");
});

test("credential exclusions respect Git path components in quoted, spaced and renamed paths", async t => {
  const repo = repository(t);
  mkdirSync(path.join(repo, "docs"));
  const old = "docs/Using .env files.md", moved = 'docs/Reading .env "files".md';
  writeFileSync(path.join(repo, old), "documentation body\n");
  mkdirSync(path.join(repo, "docs/guide b"));
  writeFileSync(path.join(repo, "docs/guide b/source"), "ambiguous rename body\n");
  git(repo, "add", "."); git(repo, "commit", "-qm", "base");
  git(repo, "mv", old, moved);
  git(repo, "mv", "docs/guide b/source", "docs/guide b/longer name");
  writeFileSync(path.join(repo, "docs/guide b/Using .env files.md"), "second documentation patch\n");
  git(repo, "add", ".");
  writeFileSync(path.join(repo, moved), "updated documentation\n");
  const evidence = store(t, { requireReceipts: true, omitEnvFiles: true });
  const context = await collectReviewContext(await resolveScope({ cwd: repo, scope: "working-tree" }), { evidence });
  assert.deepEqual(context.limitations, []);
  assert.match(sectionText(evidence, "Working tree staged diff"), /rename from docs\/Using \.env files.md/);
  assert.match(sectionText(evidence, "Working tree staged diff"), /second documentation patch/);
  assert.match(sectionText(evidence, "Working tree staged diff"), /rename to docs\/guide b\/longer name/);
  assert.match(sectionText(evidence, "Working tree unstaged diff"), /updated documentation/);
});

test("a patch beyond 384 KiB retains deleted and prior code byte-for-byte", async (t) => {
  const repo = repository(t);
  const before = Array.from({ length: 2500 }, (_, i) => `old-${i}-${"b".repeat(100)}\n`).join("");
  writeFileSync(path.join(repo, "deleted.txt"), "DELETED_ONLY_EVIDENCE\n");
  writeFileSync(path.join(repo, "changed.txt"), before);
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "base");
  rmSync(path.join(repo, "deleted.txt"));
  writeFileSync(path.join(repo, "changed.txt"), before.replaceAll("old-", "new-"));
  const scope = await resolveScope({ cwd: repo, scope: "working-tree" });
  const legacy = await collectReviewContext(scope);
  assert.equal(legacy.incomplete, true);
  assert.match(legacy.text, /full diff omitted/);
  const evidence = store(t);
  const context = await collectReviewContext(scope, { evidence });
  const expected = git(repo, "diff", "--ignore-submodules=all", "--no-ext-diff", "--no-textconv", "--find-renames");
  assert.ok(Buffer.byteLength(expected) > 384 * 1024);
  assert.equal(sectionText(evidence, "Working tree unstaged diff"), expected);
  assert.match(expected, /-DELETED_ONLY_EVIDENCE/);
  assert.equal(context.incomplete, false);
  assert.ok(context.evidence.pageCount > 1);
});

test("aggregate overflow preserves distinct base/index/current versions and untracked files", async (t) => {
  const repo = aggregateFixture(t);
  const scope = await resolveScope({ cwd: repo, scope: "working-tree" });
  const staged = git(repo, "diff", "--cached", "--submodule=diff", "--no-ext-diff", "--no-textconv", "--find-renames");
  const unstaged = git(repo, "diff", "--ignore-submodules=all", "--no-ext-diff", "--no-textconv", "--find-renames");
  assert.ok(Buffer.byteLength(staged) < 384 * 1024);
  assert.ok(Buffer.byteLength(unstaged) < 384 * 1024);
  const legacy = await collectReviewContext(scope);
  assert.deepEqual(legacy.limitations, ["overall review-context byte limit reached"]);
  const evidence = store(t);
  const context = await collectReviewContext(scope, { evidence });
  assert.equal(context.incomplete, false);
  assert.ok(Buffer.byteLength(buildReviewPrompt(scope, context)) < 8192,
    "paged review must not also inline the oversized preview");
  assert.equal(sectionText(evidence, "Working tree staged diff"), staged);
  assert.equal(sectionText(evidence, "Working tree unstaged diff"), unstaged);
  const untracked = sectionText(evidence, "Working tree untracked files");
  assert.match(untracked, /one.txt/);
  assert.match(untracked, /two.txt/);
  assert.equal((untracked.match(/u{60000}/g) ?? []).length, 2);
  for (const name of readdirSync(evidence.directory)) {
    const text = readFileSync(path.join(evidence.directory, name), "utf8");
    assert.ok(text.split("\n").length < 2000);
    assert.ok(text.split("\n").every((line) => line.length < 2000));
  }
});

for (const kind of ["individual", "aggregate"]) {
  test(`untracked ${kind} preview overflow is fully paged without staging`, async (t) => {
    const repo = repository(t);
    writeFileSync(path.join(repo, "base.txt"), "base\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "base");
    const content = kind === "individual" ? "ž".repeat(35_000) : "u".repeat(60_000);
    const names = kind === "individual" ? ["large.txt"] : ["one.txt", "two.txt", "three.txt"];
    for (const name of names) writeFileSync(path.join(repo, name), `${content}\nEND-${name}\n`);
    const initial = await captureFingerprint({ cwd: repo, scope: "working-tree" });
    const scope = await resolveScope({ cwd: repo, scope: "working-tree" });
    assert.equal((await collectReviewContext(scope)).incomplete, true);

    const evidence = store(t);
    const context = await collectReviewContext(scope, { evidence });
    assert.equal(context.incomplete, false);
    assert.ok(context.evidence.pageCount > 1);
    assert.ok(Buffer.byteLength(buildReviewPrompt(scope, context)) < 8192);
    const captured = sectionText(evidence, "Working tree untracked files");
    for (const name of names) assert.ok(captured.includes(`${content}\nEND-${name}\n`));
    assert.doesNotMatch(captured, /omitted=/);
    const manifest = JSON.parse(readFileSync(context.evidence.manifestPath));
    assert.equal(manifest.captureComplete, true);
    assert.equal((await captureFingerprint({ cwd: repo, scope: "working-tree" })).fingerprint, initial.fingerprint);
    assert.equal(git(repo, "diff", "--cached", "--name-only"), "");
  });
}

test("paged untracked capture still refuses evidence beyond its shared budget", async (t) => {
  const repo = repository(t);
  writeFileSync(path.join(repo, "base.txt"), "base\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "base");
  writeFileSync(path.join(repo, "source.txt"), "x".repeat(2048));
  const scope = await resolveScope({ cwd: repo, scope: "working-tree" });
  const evidence = store(t, { maxBytes: 1024 });
  const context = await collectReviewContext(scope, { evidence });
  assert.equal(context.incomplete, true);
  assert.ok(evidence.bytes <= 1024);
  assert.throws(() => reviewResult(evidence.assessReport('{"complete":true}', context), JSON.parse),
    (error) => error.code === "INCOMPLETE_REVIEW_EVIDENCE");
});

for (const [provider, runner] of [["claude", runClaudeReview], ["codex", runCodexReview], ["cursor", runCursorReview], ["antigravity", runAntigravityReview]]) {
  test(`${provider} refuses incomplete structured evidence before invoking the provider`, async (t) => {
    const repo = repository(t);
    writeFileSync(path.join(repo, "base.txt"), "base\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "base");
    writeFileSync(path.join(repo, "binary.bin"), Buffer.from([1, 0, 2]));
    const initial = await captureFingerprint({ cwd: repo, scope: "working-tree" });
    const helper = mkdtempSync(path.join(os.tmpdir(), "jig-incomplete-evidence-"));
    t.after(() => rmSync(helper, { recursive: true, force: true }));
    const marker = path.join(helper, "invoked");
    const fake = path.join(helper, "provider.mjs");
    writeFileSync(fake, `#!/usr/bin/env node\nimport {writeFileSync} from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'invoked');\n`);
    chmodSync(fake, 0o755);
    let parsed = false;
    await assert.rejects(runner({ cwd: repo, scope: "working-tree", model: "test-model", effort: "high",
      launcher: "none", fileAccess: "restricted", timeoutMs: 10_000, expectedFingerprint: initial.fingerprint }, {
      [`${provider}Bin`]: fake,
      parseReport: () => { parsed = true; return {}; },
    }), (error) => error.code === "INCOMPLETE_REVIEW_EVIDENCE" && failureResult(error).retryable === false);
    assert.equal(existsSync(marker), false);
    assert.equal(parsed, false);
  });
}

test("branch evidence uses the pinned merge-base and preserves deleted content", async (t) => {
  const repo = repository(t);
  writeFileSync(path.join(repo, "gone.txt"), "removed\n".repeat(60_000));
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "base");
  const base = git(repo, "rev-parse", "HEAD").trim();
  rmSync(path.join(repo, "gone.txt"));
  git(repo, "commit", "-qam", "delete");
  const scope = await resolveScope({ cwd: repo, scope: "branch", base });
  const evidence = store(t);
  const context = await collectReviewContext(scope, { evidence });
  const range = `${scope.mergeBaseOid}..${scope.headOid}`;
  assert.equal(sectionText(evidence, `Branch diff ${range}`),
    git(repo, "diff", "--no-ext-diff", "--no-textconv", "--submodule=diff", "--find-renames", range));
  assert.equal(context.incomplete, false);
});

for (const scopeName of ["branch", "working-tree"]) {
  test(`${scopeName} capture skips an oversized first file and retains later patches`, async (t) => {
    const repo = repository(t);
    mkdirSync(path.join(repo, ".agent"));
    writeFileSync(path.join(repo, ".agent", "state.jsonl"), "old record\n");
    writeFileSync(path.join(repo, "removed.ts"), "export const deleted = 'DELETED_SOURCE';\n");
    writeFileSync(path.join(repo, "source.ts"), "export const value = 'BEFORE_SOURCE';\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "base");
    const base = git(repo, "rev-parse", "HEAD").trim();
    // One long JSON line: the collector must skip without buffering the line
    // or stopping the Git process before it reaches the source files.
    writeFileSync(path.join(repo, ".agent", "state.jsonl"), JSON.stringify({ log: "x".repeat(3 * 1024 * 1024) }));
    rmSync(path.join(repo, "removed.ts"));
    writeFileSync(path.join(repo, "source.ts"), "export const value = 'AFTER_SOURCE';\n");
    if (scopeName === "branch") git(repo, "commit", "-qam", "change");
    const scope = await resolveScope({ cwd: repo, scope: scopeName, base });
    const evidence = store(t);
    const context = await collectReviewContext(scope, { evidence });
    const section = scopeName === "branch"
      ? `Branch diff ${scope.mergeBaseOid}..${scope.headOid}` : "Working tree unstaged diff";
    const expected = git(repo, "diff", ...(scopeName === "branch" ? [`${base}..HEAD`] : []),
      "--", "removed.ts", "source.ts");
    assert.equal(sectionText(evidence, section), expected);
    assert.equal(context.incomplete, true);
    assert.match(context.limitations.join(" "), /state\.jsonl.*file patch omitted/);
    assert.ok(evidence.bytes < 10_000, "omitted patches must not spend the evidence budget");
  });
}

test("a file that exceeds remaining total capacity leaves room for smaller later files", (t) => {
  const evidence = store(t, { maxBytes: 300 });
  const stream = evidence.startDiff("changes");
  const first = "diff --git a/large.txt b/large.txt\n" + "+large\n".repeat(100);
  const last = "diff --git a/last.ts b/last.ts\n-old\n+new\n";
  for (const byte of Buffer.from(first + last)) stream.write(Buffer.from([byte]));
  stream.end();
  assert.equal(sectionText(evidence, "changes"), last);
  assert.match([...evidence.limitations].join(" "), /large\.txt.*evidence byte limit/);
});

test("file framing preserves rename headers, Unicode, and diff-like content across chunks", (t) => {
  const evidence = store(t);
  const original = "diff --git a/old.ts b/new.ts\nsimilarity index 80%\nrename from old.ts\nrename to new.ts\n"
    + "--- a/old.ts\n+++ b/new.ts\n@@ -1 +1 @@\n-old\n+diff --git 🙂\n"
    + "diff --git a/next.ts b/next.ts\n--- a/next.ts\n+++ b/next.ts\n@@ -1 +1 @@\n-before\n+after";
  const stream = evidence.startDiff("changes");
  const bytes = Buffer.from(original);
  for (let i = 0; i < bytes.length; i += 7) stream.write(bytes.subarray(i, i + 7));
  stream.end();
  assert.equal(sectionText(evidence, "changes"), original);
  assert.equal(evidence.limitations.size, 0);
});

test("paged submodule patches retain commit, staged, and unstaged distinctions", async (t) => {
  const source = repository(t);
  writeFileSync(path.join(source, "file.txt"), "base\n".repeat(80_000));
  git(source, "add", ".");
  git(source, "commit", "-qm", "base");
  const repo = repository(t);
  git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "vendor/lib");
  git(repo, "commit", "-qm", "submodule");
  const submodule = path.join(repo, "vendor/lib");
  git(submodule, "config", "user.name", "Test");
  git(submodule, "config", "user.email", "test@example.invalid");
  const base = git(submodule, "rev-parse", "HEAD").trim();
  writeFileSync(path.join(submodule, "file.txt"), "committed\n".repeat(80_000));
  git(submodule, "commit", "-qam", "advance");
  const head = git(submodule, "rev-parse", "HEAD").trim();
  writeFileSync(path.join(submodule, "file.txt"), "staged\n".repeat(80_000));
  git(submodule, "add", ".");
  writeFileSync(path.join(submodule, "file.txt"), "current\n".repeat(80_000));
  const scope = await resolveScope({ cwd: repo, scope: "working-tree" });
  const evidence = store(t);
  const context = await collectReviewContext(scope, { evidence });
  assert.equal(context.incomplete, false);
  const shared = ["--no-ext-diff", "--no-textconv", "--find-renames"];
  assert.equal(sectionText(evidence, `Submodule vendor/lib commit change ${base}..${head}`),
    git(submodule, "diff", ...shared, `${base}..${head}`));
  assert.equal(sectionText(evidence, "Submodule vendor/lib staged diff"),
    git(submodule, "diff", "--cached", "--submodule=diff", ...shared));
  assert.equal(sectionText(evidence, "Submodule vendor/lib unstaged diff"),
    git(submodule, "diff", "--ignore-submodules=all", ...shared));
});

test("real evidence limits remain partial even with every available page attested", async (t) => {
  const repo = aggregateFixture(t);
  const evidence = store(t, { maxBytes: 5000 });
  const scope = await resolveScope({ cwd: repo, scope: "working-tree" });
  const context = await collectReviewContext(scope, { evidence });
  assert.equal(context.incomplete, true);
  assert.match(context.limitations.join(" "), /evidence byte limit/);
  const receipt = JSON.stringify({ verdict: "clean", reviewed: pages(evidence).map(({ id, receipt }) => ({ id, receipt })) });
  const report = reviewResult(evidence.assessReport(`No findings.\n<review-coverage>${receipt}</review-coverage>`, context));
  assert.match(report, /Evidence coverage: limited/);
  assert.match(report, /Capture limitations/);
});

test("missing, forged, and duplicate page receipts cannot imply complete coverage", (t) => {
  const evidence = store(t);
  evidence.add("patch", "-before\n+after\n");
  evidence.required = true;
  const context = evidence.finish({ repoRoot: "/repo", label: "test" }, { limitations: [] });
  const [{ id, receipt }] = pages(evidence);
  const assess = reviewed => evidence.assessReport(withCoverage("No findings.", reviewed), context);
  assert.equal(evidence.assessReport("No findings.", context).coverage, "none");
  assert.equal(assess([{ id, receipt: "forged" }]).coverage, "none");
  assert.equal(assess([{ id, receipt }, { id, receipt }]).coverage, "limited");
  const report = reviewResult(assess([{ id, receipt }]));
  assert.match(report, /reviewer-attested; 1\/1/);
  assert.doesNotMatch(report, new RegExp(receipt));
});

test("streaming pages preserve UTF-8, BOMs and arbitrarily split input", (t) => {
  const evidence = store(t);
  const original = `\uFEFF${"🙂\n\"\\".repeat(10_000)}`;
  const bytes = Buffer.from(original);
  const stream = evidence.start("unicode");
  for (let i = 0; i < bytes.length; i += 71) stream.write(bytes.subarray(i, i + 71));
  stream.end();
  assert.equal(sectionText(evidence, "unicode"), original);
});

test("evidence capture observes cancellation and deadlines", (t) => {
  const controller = new AbortController();
  const evidence = store(t, { signal: controller.signal });
  controller.abort(new Error("test cancellation"));
  assert.throws(() => evidence.add("patch", "text"), /test cancellation/);
  const expired = store(t, { deadlineAt: Date.now() - 1 });
  assert.throws(() => expired.add("patch", "text"), (error) => error.timedOut === true);
});

// Claude and Cursor are handed the evidence directory; Antigravity starts in it.
const REPORT_FORMATS = { claude: report => JSON.stringify({ result: report }), cursor: report => report,
  antigravity: report => JSON.stringify({ status: "SUCCESS", response: report }) };
const EVIDENCE_RUNNERS = { claude: runClaudeReview, cursor: runCursorReview, antigravity: runAntigravityReview };
for (const provider of ["claude", "cursor", "antigravity"]) {
  test(`${provider} adapter exposes evidence through read-only directory access and cleans it`, async (t) => {
    if (provider === "cursor") { fixtureCursorKey(t); fixtureHostProfile(t); }
    const repo = aggregateFixture(t);
    const helperDir = mkdtempSync(path.join(os.tmpdir(), "jig-evidence-provider-"));
    t.after(() => rmSync(helperDir, { recursive: true, force: true }));
    const capturePath = path.join(helperDir, "capture.json");
    const fake = path.join(helperDir, "provider.mjs");
    writeFileSync(fake, `#!/usr/bin/env node
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const dir = args.includes('--add-dir') ? args[args.indexOf('--add-dir') + 1] : process.cwd();
const manifest = JSON.parse(readFileSync(path.join(dir, 'manifest.json')));
const pages = readdirSync(dir).filter(n => /^page-\\d+\\.json$/.test(n)).sort().map(n => JSON.parse(readFileSync(path.join(dir,n))));
writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({args, dir, manifest, pages}));
process.stdin.resume();
const report = 'No findings.\\n<review-coverage>' + JSON.stringify({verdict: 'clean', reviewed: pages.map(({id,receipt}) => ({id,receipt}))}) + '</review-coverage>';
const { sendReport } = await import(${JSON.stringify(import.meta.resolve("./fixtures/provider-evidence.mjs"))});
sendReport(${JSON.stringify(provider)}, report, 'fixture-model');
`);
    chmodSync(fake, 0o755);
    const initial = await captureFingerprint({ cwd: repo, scope: "working-tree" });
    const options = { ...(provider === "cursor" ? { fileAccess: "host" } : {}), cwd: repo, scope: "working-tree", model: "opus", effort: "high",
      expectedFingerprint: initial.fingerprint, timeoutMs: 10_000 };
    const report = await EVIDENCE_RUNNERS[provider](options, { [`${provider}Bin`]: fake });
    const captured = JSON.parse(readFileSync(capturePath));
    assert.ok(captured.pages.length > 1);
    if (provider === "claude") {
      assert.ok(captured.args.includes("--restricted"));
      assert.equal(captured.args[captured.args.indexOf("--tools") + 1], "Read,Glob,Grep");
    } else if (provider === "antigravity") {
      const { permissions } = JSON.parse(captured.args[captured.args.indexOf("--settings") + 1]);
      assert.ok(permissions.deny.includes("write_file(*)") && permissions.deny.includes("command(*)"));
      assert.equal(captured.args.includes("--sandbox"), false);
    } else {
      assert.equal(captured.args[captured.args.indexOf("--mode") + 1], "ask");
      assert.equal(captured.args[captured.args.indexOf("--sandbox") + 1], "disabled");
    }
    assert.match(report, /Evidence coverage: reviewer-attested/);
    assert.equal(existsSync(captured.dir), false);
    assert.equal((await captureFingerprint({ cwd: repo, scope: "working-tree" })).fingerprint, initial.fingerprint);
  });

  for (const failure of ["provider error", "deadline", "cancellation", "scope mutation"]) {
    test(`${provider} cleans paged evidence after ${failure}`, async (t) => {
      if (provider === "cursor") { fixtureCursorKey(t); fixtureHostProfile(t); }
      const repo = aggregateFixture(t);
      const helperDir = mkdtempSync(path.join(os.tmpdir(), "jig-evidence-failure-"));
      t.after(() => rmSync(helperDir, { recursive: true, force: true }));
      const captured = path.join(helperDir, "directory.txt");
      const fake = path.join(helperDir, "provider.mjs");
      writeFileSync(fake, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { readEvidence, sendReport, withCoverage } from ${JSON.stringify(providerFixtureUrl)};
const args = process.argv.slice(2);
writeFileSync(${JSON.stringify(captured)}, args.includes('--add-dir') ? args[args.indexOf('--add-dir') + 1] : process.cwd());
process.stdin.resume();
${failure === "provider error" ? "process.exit(1);" : failure === "scope mutation"
    ? `writeFileSync(${JSON.stringify(path.join(repo, "mutation.txt"))}, 'changed'); ${provider === "cursor" ? 'sendReport("cursor", withCoverage("stale report", readEvidence(process.cwd()).reviewed));' : `process.stdout.write(${JSON.stringify(REPORT_FORMATS[provider]("stale report"))});`}`
    : "setInterval(() => {}, 1000);"}
`);
      chmodSync(fake, 0o755);
      const controller = new AbortController();
      const initial = await captureFingerprint({ cwd: repo, scope: "working-tree" });
      const options = { ...(provider === "cursor" ? { fileAccess: "host" } : {}), cwd: repo, scope: "working-tree", model: "opus", effort: "high",
        expectedFingerprint: initial.fingerprint, timeoutMs: 10_000 };
      const dependencies = {
        [`${provider}Bin`]: fake, signal: controller.signal, metaFile: path.join(helperDir, "cursor-meta.json"),
        // Long enough for the provider to start and record its directory on a busy machine.
        ...(failure === "deadline" ? { providerTimeout: () => 1_000 } : {}),
      };
      let timer;
      if (failure === "cancellation") {
        timer = setInterval(() => {
          if (existsSync(captured)) controller.abort(Object.assign(new Error("test cancellation"), { cancelled: true }));
        }, 10);
        t.after(() => clearInterval(timer));
      }
      await assert.rejects(EVIDENCE_RUNNERS[provider](options, dependencies),
      (error) => failure === "deadline" ? error.timedOut === true
        : failure === "cancellation" ? error.cancelled === true
          : failure === "scope mutation" ? error.scopeChanged === true : error.exitCode === 1);
      clearInterval(timer);
      if (provider === "cursor" && failure === "scope mutation") {
        const metadata = JSON.parse(readFileSync(dependencies.metaFile, "utf8"));
        assert.equal(metadata.coverage, "reviewer-attested");
        assert.equal(metadata.status, "not reviewed");
      }
      assert.equal(existsSync(readFileSync(captured, "utf8")), false);
    });
  }
}

test("structured bridges require valid complete coverage even if the report claims completeness", t => {
  const evidence = store(t);
  evidence.add("patch", "-before\n+after\n"); evidence.required = true;
  const context = evidence.finish({ repoRoot: "/repo", label: "test" }, { limitations: [] });
  const [{ id, receipt }] = pages(evidence);
  const report = '{"complete":true,"evidence":"Evidence coverage: reviewer-attested;"}';
  const deliver = (text, capture = context) => reviewResult(evidence.assessReport(text, capture), JSON.parse);
  for (const reviewed of [[], [{ id, receipt: "forged" }], [{ id, receipt }, { id, receipt }]]) {
    assert.throws(() => deliver(withCoverage(report, reviewed)),
      error => /complete valid coverage receipts/.test(error.message) && failureResult(error).retryable !== false);
  }
  const valid = withCoverage(report, [{ id, receipt }]);
  assert.deepEqual(deliver(valid), JSON.parse(report));
  assert.throws(() => deliver(valid, { ...context, incomplete: true }), /Incomplete review evidence/);
});


test("restricted evidence drops unrecognized patch records without copying their contents", t => {
  const evidence = store(t, { omitEnvFiles: true });
  const stream = evidence.startDiff("diff");
  stream.write(Buffer.from("unexpected preamble\ndiff --git a/a b/a\n+valid\nunknown file delimiter\n+unframed payload\ndiff --git a/b b/b\n+ordinary file\n"));
  stream.end();
  assert.match(sectionText(evidence, "diff"), /ordinary file/);
  assert.doesNotMatch(sectionText(evidence, "diff"), /unframed payload|unexpected preamble/);
  assert.deepEqual([...evidence.limitations], ["diff: unrecognized Git patch framing; content omitted"]);
});

test("panel completion follows the explicit verdict independently of how the body is phrased", t => {
  const evidence = store(t, { requireReceipts: true });
  evidence.add("patch", "change");
  const context = evidence.finish({ repoRoot: "/repo", label: "test" }, { limitations: [] });
  const reviewed = pages(evidence).map(({ id, receipt }) => ({ id, receipt }));
  const report = (body, verdict) => reviewResult(evidence.assessReport(
    `${body}\n<review-coverage>${JSON.stringify({ reviewed, verdict })}</review-coverage>`, context));
  assert.match(report("I have no actionable findings.", "clean"), /reviewer-attested/);
  for (const verdict of ["refused", undefined, "unknown"]) {
    assert.throws(() => report("No findings can be reported because I could not review the patch.", verdict), /No review/);
  }
});
