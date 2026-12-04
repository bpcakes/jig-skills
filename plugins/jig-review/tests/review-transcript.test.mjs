import "./fixtures/no-default-launcher.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { advance, status, TERMINAL } from "../skills/review-fix-loop/scripts/review-fix-loop.mjs";
import { createWorkingTreeRun as createRun } from "./fixtures/working-tree-loop.mjs";
import { parseArgs } from "../skills/review-fix-loop/scripts/loop-options.mjs";
import { failureResult } from "../skills/review-fix-loop/scripts/provider-bridge.mjs";
import { childEnvironment } from "../skills/panel-review/scripts/provider-launch.mjs";
import { MAX_TRANSCRIPT_BYTES, TRANSCRIPT_FILE, TRANSCRIPT_VARIABLE, openTranscript, retainedTranscriptBytes, transcriptFacts, transcriptLink, transcriptMetaPath, transcriptReservation } from "../skills/panel-review/scripts/review-transcript.mjs";

const reviewer = fileURLToPath(new URL("./fixtures/transcript-reviewer.mjs", import.meta.url));
function scratch(t) {
  const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), "jig-transcript-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("a transcript keeps the provider's bytes privately and settles with its facts", t => {
  const file = path.join(scratch(t), TRANSCRIPT_FILE);
  assert.equal(openTranscript(null, { provider: "claude", kind: "event-stream" }), null, "a standalone review keeps no transcript");
  assert.equal(openTranscript("", { provider: "claude", kind: "event-stream" }), null);
  const transcript = openTranscript(file, { provider: "claude", kind: "event-stream" });
  transcript.write(Buffer.from('{"type":"assistant"}\n'));
  transcript.write('{"type":"result"}\n');
  transcript.write(Buffer.alloc(0));
  assert.equal(existsSync(transcriptMetaPath(file)), false, "facts appear only when the session settles");
  assert.deepEqual(transcript.close(), { provider: "claude", kind: "event-stream", bytes: 39, retainedBytes: 39, truncated: false });
  assert.equal(transcript.close(), null, "closing twice records nothing more");
  assert.equal(readFileSync(file, "utf8"), '{"type":"assistant"}\n{"type":"result"}\n');
  assert.equal(transcriptMetaPath(file), path.join(path.dirname(file), "transcript.meta.json"));
  assert.deepEqual(JSON.parse(readFileSync(transcriptMetaPath(file), "utf8")), { provider: "claude", kind: "event-stream", bytes: 39, retainedBytes: 39, truncated: false });
  for (const name of [file, transcriptMetaPath(file)]) assert.equal(statSync(name).mode & 0o077, 0, `${name} is private`);
  assert.equal(MAX_TRANSCRIPT_BYTES, 32 * 1024 * 1024);
});

test("a transcript stops keeping bytes at its limit and says so", t => {
  const file = path.join(scratch(t), TRANSCRIPT_FILE);
  const transcript = openTranscript(file, { provider: "codex", kind: "event-stream", limitBytes: 10 });
  transcript.write("12345678");
  transcript.write("90abcdef");
  transcript.write("ignored");
  assert.deepEqual(transcript.close(), { provider: "codex", kind: "event-stream", bytes: 23, retainedBytes: 10, truncated: true });
  assert.equal(readFileSync(file, "utf8"), "1234567890");
});

test("an unusable transcript location fails before the provider runs, without blaming the provider", t => {
  const directory = scratch(t);
  for (const file of ["relative/transcript.jsonl", path.join(directory, "missing", TRANSCRIPT_FILE)]) {
    assert.throws(() => openTranscript(file, { provider: "claude", kind: "event-stream" }), error => {
      assert.match(error.message, /^Review transcript setup failed/);
      // The message may name ENOENT; only the provider's own error channel may
      // disable a provider, and a transcript failure leaves it empty.
      assert.equal(error.providerError, "");
      assert.equal(failureResult(error).retryable, undefined);
      return true;
    });
  }
  assert.throws(() => openTranscript(path.join(directory, TRANSCRIPT_FILE), { provider: "claude", kind: "chat" }), /Unsupported transcript kind/);
});

test("a record cut short by a write error is left unsettled, not reported as size-capped", { skip: !existsSync("/dev/full") }, t => {
  const file = path.join(scratch(t), TRANSCRIPT_FILE);
  symlinkSync("/dev/full", file);
  const transcript = openTranscript(file, { provider: "claude", kind: "event-stream" });
  assert.throws(() => transcript.write("an event the device refuses\n"), error => /^Review transcript write failed/.test(error.message) && error.providerError === "");
  assert.equal(transcript.close(), null);
  assert.equal(existsSync(transcriptMetaPath(file)), false);
});

test("facts count only as a small regular file that agrees with the transcript", { timeout: 30000 }, t => {
  const directory = scratch(t), file = path.join(directory, TRANSCRIPT_FILE), meta = transcriptMetaPath(file);
  writeFileSync(file, "0123456789");
  const facts = (fields = {}) => JSON.stringify({ provider: "claude", kind: "event-stream", bytes: 10, retainedBytes: 10, truncated: false, ...fields });
  const unsettled = { retainedBytes: 10, settled: false };
  writeFileSync(meta, facts());
  assert.deepEqual(transcriptFacts(file), { provider: "claude", kind: "event-stream", bytes: 10, retainedBytes: 10, truncated: false });
  writeFileSync(meta, facts({ bytes: 12, truncated: true }));
  assert.deepEqual(transcriptFacts(file), { provider: "claude", kind: "event-stream", bytes: 12, retainedBytes: 10, truncated: true });
  for (const [reason, fields] of [
    ["a size the transcript does not have", { bytes: 7, retainedBytes: 7 }],
    ["fewer bytes printed than kept", { bytes: 9 }],
    ["truncation the counts contradict", { truncated: true }],
    ["no truncation flag", { truncated: undefined }],
    ["an unknown kind", { kind: "chat" }],
  ]) {
    writeFileSync(meta, facts(fields));
    assert.deepEqual(transcriptFacts(file), unsettled, reason);
  }
  writeFileSync(meta, `${" ".repeat(5000)}${facts()}`);
  assert.deepEqual(transcriptFacts(file), unsettled, "a facts file is a few short fields");
  // Neither a link nor a pipe is followed or read; a pipe must not block.
  const elsewhere = path.join(directory, "facts.json");
  writeFileSync(elsewhere, facts());
  rmSync(meta);
  symlinkSync(elsewhere, meta);
  assert.deepEqual(transcriptFacts(file), unsettled, "a link");
  rmSync(meta);
  execFileSync("mkfifo", [meta]);
  assert.deepEqual(transcriptFacts(file), unsettled, "a pipe");
  // The retained size is the transcript's own, and only a regular file has one.
  assert.equal(retainedTranscriptBytes(file), 10);
  assert.equal(retainedTranscriptBytes(path.join(directory, "missing.jsonl")), 0);
  assert.equal(retainedTranscriptBytes(meta), 0);
});

test("a provisional transcript link is read again once its session settles", t => {
  const file = path.join(scratch(t), TRANSCRIPT_FILE);
  writeFileSync(file, "partial");
  const provisional = transcriptLink(undefined, file);
  assert.deepEqual(provisional, { path: file, retainedBytes: 7, settled: false });
  // A worker lost while its adapter was still finishing: the adapter later
  // completes the record and writes its facts.
  writeFileSync(file, "partial and the rest\n");
  writeFileSync(transcriptMetaPath(file), JSON.stringify({ provider: "codex", kind: "event-stream", bytes: 21, retainedBytes: 21, truncated: false }));
  const settled = transcriptLink(provisional, file);
  assert.deepEqual(settled, { path: file, provider: "codex", kind: "event-stream", bytes: 21, retainedBytes: 21, truncated: false });
  writeFileSync(file, "rewritten");
  rmSync(transcriptMetaPath(file));
  assert.equal(transcriptLink(settled, file), settled, "settled facts are final");
});

test("a reviewer's reservation covers only what running siblings may still add", () => {
  const mebibyte = 1024 * 1024;
  assert.equal(transcriptReservation(), MAX_TRANSCRIPT_BYTES);
  assert.equal(transcriptReservation([0]), 2 * MAX_TRANSCRIPT_BYTES);
  // Bytes a sibling already wrote are counted by storage itself.
  assert.equal(transcriptReservation([10 * mebibyte]), 2 * MAX_TRANSCRIPT_BYTES - 10 * mebibyte);
  assert.equal(transcriptReservation([MAX_TRANSCRIPT_BYTES, 0]), 2 * MAX_TRANSCRIPT_BYTES);
});

test("the transcript location never reaches a provider process", () => {
  const environment = childEnvironment({ PATH: "/usr/bin", [TRANSCRIPT_VARIABLE]: "/run/assignments/1/transcript.jsonl" });
  assert.deepEqual(environment, { PATH: "/usr/bin" });
});

async function controllerFixture(t, scenario, config = {}, args = []) {
  const directory = scratch(t), root = path.join(directory, "repo");
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  git("config", "user.name", "Test"); git("config", "user.email", "test@example.invalid");
  writeFileSync(path.join(root, "value.cjs"), "module.exports = 2;\n");
  git("add", "."); git("commit", "-qm", "base");
  const argv = [process.execPath, reviewer, scenario];
  const run = await createRun({ cwd: root, options: parseArgs(args), config: { reviewers: [{ id: "codex", command: argv }], triageCommand: argv, repairCommand: argv, validationSandbox: "host", ...config },
    contract: { goal: "Export 2", acceptanceCriteria: [{ id: "value", description: "Export 2" }], nonGoals: [], compatibilityConstraints: [], permittedBehaviorChanges: [],
      requiredValidation: [{ id: "unit", argv: [process.execPath, "-e", "require('node:assert/strict').equal(require('./value.cjs'),2)"] }] } });
  t.after(() => rmSync(path.dirname(run.workspaceRoot), { recursive: true, force: true }));
  return run;
}
async function finish(run) {
  for (let n = 0; n < 800; n++) {
    run = await advance(run.directory);
    if (TERMINAL.has(run.phase) && !status(run).waiting) return run;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail(`Run did not finish: ${JSON.stringify(status(run))}`);
}

test("every launched reviewer leaves a transcript that its attempt links", async t => {
  const done = await finish(await controllerFixture(t, "settled"));
  assert.equal(done.phase, "CONVERGED", JSON.stringify(status(done)));
  assert.ok(done.attempts.length >= 2);
  for (const attempt of done.attempts) {
    const file = path.join(done.directory, "assignments", attempt.id, TRANSCRIPT_FILE);
    const line = `${JSON.stringify({ type: "command", assignment: attempt.id, command: "rg value" })}\n`;
    assert.deepEqual(attempt.transcript, { path: file, provider: "codex", kind: "event-stream", bytes: line.length, retainedBytes: line.length, truncated: false });
    assert.equal(readFileSync(file, "utf8"), line);
  }
  // Triage ran through the same command and was given no location (the fixture
  // fails otherwise), and its assignment directory holds no transcript.
  const triage = done.assignmentAttempts.filter(attempt => attempt.role === "triage");
  assert.ok(triage.length >= 1);
  for (const attempt of triage) {
    assert.equal(attempt.transcript, undefined);
    assert.equal(existsSync(path.join(done.directory, "assignments", attempt.id, TRANSCRIPT_FILE)), false);
  }
});

test("a reviewer that dies mid-session still leaves its partial transcript linked", async t => {
  const done = await finish(await controllerFixture(t, "killed"));
  assert.equal(done.phase, "REVIEW_INCOMPLETE", JSON.stringify(status(done)));
  const failed = done.attempts.filter(attempt => attempt.error);
  assert.ok(failed.length >= 1);
  for (const attempt of failed) {
    const file = path.join(done.directory, "assignments", attempt.id, TRANSCRIPT_FILE);
    assert.deepEqual(attempt.transcript, { path: file, retainedBytes: statSync(file).size, settled: false });
    assert.ok(attempt.transcript.retainedBytes > 0);
    assert.equal(existsSync(transcriptMetaPath(file)), false);
  }
  // A sibling stopped by the verdict is never consumed; whatever it recorded
  // before it was cancelled is linked all the same.
  for (const attempt of done.attempts) {
    assert.equal(Boolean(attempt.transcript), existsSync(path.join(done.directory, "assignments", attempt.id, TRANSCRIPT_FILE)), attempt.id);
  }
});

for (const [scenario, expected] of [
  // Facts that disagree with the transcript on disk are not taken at their word.
  ["forged", file => ({ retainedBytes: statSync(file).size, settled: false, path: file })],
  ["malformed", file => ({ retainedBytes: statSync(file).size, settled: false, path: file })],
]) test(`a ${scenario} facts file cannot move the link or add fields to the run record`, async t => {
  const done = await finish(await controllerFixture(t, scenario));
  assert.equal(done.phase, "CONVERGED", JSON.stringify(status(done)));
  assert.ok(done.attempts.length >= 2);
  for (const attempt of done.attempts) {
    const file = path.join(done.directory, "assignments", attempt.id, TRANSCRIPT_FILE);
    assert.deepEqual(attempt.transcript, expected(file));
  }
});

test("a concurrent review wave reserves a transcript for every reviewer still recording", async t => {
  // Each reviewer is still recording when its sibling is issued.
  const argv = [process.execPath, reviewer, "slow"], mebibyte = 1024 * 1024;
  // Room for one 32 MiB transcript, not two.
  const storage = { maxSourceBytes: mebibyte, maxRunBytes: 48 * mebibyte, maxRetainedBytes: 48 * mebibyte };
  const reviewers = [{ id: "codex", command: argv }, { id: "claude", command: argv }];
  const serial = await finish(await controllerFixture(t, "slow", { reviewers, storage, reviewConcurrency: 1 }, ["--reviewers", "codex,claude"]));
  assert.equal(serial.phase, "CONVERGED", JSON.stringify(status(serial)));
  const wave = await finish(await controllerFixture(t, "slow", { reviewers, storage, reviewConcurrency: 2 }, ["--reviewers", "codex,claude"]));
  assert.equal(wave.outcome.code, "STORAGE_LIMIT", JSON.stringify(status(wave)));
  assert.match(wave.outcome.reason, /maxRunBytes/);
});
