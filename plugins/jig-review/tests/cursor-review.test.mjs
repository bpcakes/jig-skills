import { providerFixtureUrl, fixtureHostProfile } from "./fixtures/cursor-process.mjs";
import { readBrief, reviewGuidance } from "../skills/panel-review/scripts/review-brief.mjs";
import assert from "node:assert/strict";
import { failureResult } from "../skills/review-fix-loop/scripts/provider-bridge.mjs";
import { pinValidationLogs, stageValidationLogs } from "../skills/panel-review/scripts/cursor-validation-logs.mjs";
import { fixtureCursorKey } from "./fixtures/provider-evidence.mjs";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildCursorArgs,
  parseArgs,
  parseCursorResult,
  runCursorReview,
} from "../skills/panel-review/scripts/cursor-review.mjs";
import { parseArgs as parseReviewOptions } from "../skills/panel-review/scripts/review-options.mjs";
import { captureFingerprint } from "../skills/panel-review/scripts/scope-fingerprint.mjs";


test.beforeEach(fixtureCursorKey);

const cursorScript = fileURLToPath(new URL(
  "../skills/panel-review/scripts/cursor-review.mjs",
  import.meta.url,
));

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function makeRepository() {
  const repo = mkdtempSync(path.join(os.tmpdir(), "jig-cursor-review-test-"));
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.name", "Adapter Test"]);
  git(repo, ["config", "user.email", "adapter@example.invalid"]);
  writeFileSync(path.join(repo, "example.js"), "export const value = 1;\n");
  git(repo, ["add", "example.js"]);
  git(repo, ["commit", "-qm", "initial"]);
  return repo;
}

async function workingTreeFingerprint(repo) {
  return (await captureFingerprint({
    cwd: repo,
    scope: "working-tree",
    base: null,
    timeoutMs: 5_000,
  })).fingerprint;
}

async function waitForProcessGone(pid, timeoutMs = 2_000) {
  const deadlineAt = Date.now() + timeoutMs;
  while (Date.now() < deadlineAt) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") return;
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`process ${pid} was still present after ${timeoutMs} ms`);
}

test("Cursor preserves verified coverage and classifies failures before attaching metadata", async t => {
  const repo = makeRepository();
  const dir = mkdtempSync(path.join(os.tmpdir(), "jig-cursor-ENOENT-"));
  t.after(() => { for (const location of [repo, dir]) rmSync(location, { recursive: true, force: true }); });
  writeFileSync(path.join(repo, "example.js"), "updated\n");
  const expectedFingerprint = await workingTreeFingerprint(repo);
  const executable = path.join(dir, "fixture");
  writeFileSync(executable, `#!${process.execPath}
import { readEvidence, sendReport, withCoverage } from ${JSON.stringify(providerFixtureUrl)};
const model = process.argv[process.argv.indexOf("--model") + 1];
const { reviewed } = readEvidence(process.cwd());
if (model === "separate-footer") {
  const body = JSON.stringify({ findings: ["fixture finding"] });
  const report = withCoverage(body, reviewed, "findings");
  console.log(JSON.stringify({ type: "system", subtype: "init", model }));
  for (const text of ["Checking the assignment.", body, report.slice(body.length).trim()]) {
    console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }));
  }
  console.log(JSON.stringify({ type: "result", subtype: "success", result: "Checking the assignment." + report }));
} else if (model === "transient" || model === "auth") {
  console.log(JSON.stringify({ type: "system", subtype: "init", model: "ENOENT" }));
  console.error(model === "auth" ? "authentication required" : "service busy");
  process.exitCode = 1;
} else {
  if (reviewed.length < 2) throw new Error("Fixture requires multiple evidence pages");
  const receipts = model === "partial" ? reviewed.slice(0, 1) : reviewed;
  sendReport("cursor", withCoverage("{}", receipts, "refused"));
}
`, { mode: 0o755 });
  for (const [model, coverage] of [["refusal", "reviewer-attested"], ["partial", "limited"], ["transient", "none"], ["auth", "none"]]) {
    const metaFile = path.join(dir, model + ".json");
    const options = { cwd: repo, scope: "working-tree", expectedFingerprint, model, timeoutMs: 10_000 };
    const parseReport = model === "partial" ? JSON.parse : undefined;
    await assert.rejects(runCursorReview(options, { cursorBin: executable, metaFile, parseReport }), error => {
      assert.match(error.message, /Metadata: .*ENOENT/);
      assert.equal(failureResult(error).retryable, model === "auth" ? false : undefined);
      return true;
    });
    const metadata = JSON.parse(readFileSync(metaFile));
    assert.equal(metadata.status, "not reviewed");
    assert.equal(metadata.coverage, coverage);
  }
  const options = { cwd: repo, scope: "working-tree", expectedFingerprint, model: "separate-footer", timeoutMs: 10_000 };
  assert.deepEqual(await runCursorReview(options, { cursorBin: executable, parseReport: JSON.parse,
    metaFile: path.join(dir, "split.json") }), { findings: ["fixture finding"] });
});

test("interrupted Cursor output is uncertain and a malformed final report is retryable", async t => {
  const repo = makeRepository();
  const dir = mkdtempSync(path.join(os.tmpdir(), "jig-cursor-stream-"));
  t.after(() => { for (const location of [repo, dir]) rmSync(location, { recursive: true, force: true }); });
  const expectedFingerprint = await workingTreeFingerprint(repo);
  const cursorBin = path.join(dir, "fixture");
  writeFileSync(cursorBin, `#!${process.execPath}
const model = process.argv[process.argv.indexOf("--model") + 1];
if (["empty", "no-init", "cleanup-failure"].includes(model)) {
  if (model !== "no-init") console.log(JSON.stringify({ type: "system", subtype: "init", model }));
  console.log(JSON.stringify({ type: "result", subtype: "success", result: "" }));
  setTimeout(() => {
    if (model === "cleanup-failure") { console.error("fixture cleanup"); process.exitCode = 17; }
  }, 100);
} else {
  process.stdout.write(model === "streaming" ? "invalid\\n" : "invalid");
  if (model === "streaming") setInterval(() => {}, 1000);
}
`, { mode: 0o700 });
  for (const model of ["streaming", "exited", "empty", "no-init", "cleanup-failure"]) {
    const options = { cwd: repo, scope: "working-tree", model, expectedFingerprint, timeoutMs: 10000 };
    await assert.rejects(runCursorReview(options, { cursorBin, metaFile: path.join(dir, model + ".json") }), error => {
      if (model === "cleanup-failure") assert.equal(error.exitCode, 17, "terminal validation must allow CLI cleanup to finish");
      else if (model === "no-init") assert.match(error.message, /no review output or reported model/);
      else assert.match(error.message, model === "empty" ? /empty result/ : /invalid stream-json event/);
      assert.equal(failureResult(error).execution, model === "streaming" ? "uncertain" : undefined);
      return true;
    });
  }
});

test("staging refuses a different log at a previously authorized path", t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "jig-log-selection-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "check.log");
  writeFileSync(file, "first");
  const logs = pinValidationLogs([file]);
  renameSync(file, path.join(dir, "old.log"));
  writeFileSync(file, "replacement");
  assert.throws(() => stageValidationLogs(logs, dir), /changed after selection/);
  assert.equal(existsSync(path.join(dir, "validation-1.log")), false);
});

test("exhausted validation log budgets are non-retryable capture failures", t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "jig-log-budget-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logs = Array.from({ length: 5 }, (_, i) => {
    const file = path.join(dir, "source-" + i);
    writeFileSync(file, i === 4 ? "stderr" : Buffer.alloc(1024 * 1024));
    return file;
  });
  assert.throws(() => stageValidationLogs(pinValidationLogs(logs), dir), error =>
    error.code === "INCOMPLETE_REVIEW_EVIDENCE" && failureResult(error).retryable === false);
});

test("Cursor arguments trust only the private evidence workspace", () => {
  const args = buildCursorArgs(
    { effort: "xhigh" },
    { repoRoot: "/tmp/repo" },
    "/tmp/prompt",
    "/tmp/prompt/review-prompt.md",
  );
  assert.deepEqual(args.slice(0, 5), ["--print", "--mode", "ask", "--sandbox", "enabled"]);
  assert.ok(args.includes("--trust"));
  assert.equal(args[args.indexOf("--workspace") + 1], "/tmp/prompt");
  assert.equal(args[args.indexOf("--model") + 1], "cursor-grok-4.6-xhigh");
  assert.equal(args[args.indexOf("--output-format") + 1], "stream-json");
  assert.equal(args.some((argument) => ["--force", "--yolo", "--approve-mcps"].includes(argument)), false);

  const fastArgs = buildCursorArgs(
    { effort: "xhigh", speed: "fast" },
    { repoRoot: "/tmp/repo" },
    "/tmp/prompt",
    "/tmp/prompt/review-prompt.md",
  );
  assert.equal(
    fastArgs[fastArgs.indexOf("--model") + 1],
    "cursor-grok-4.6-xhigh-fast",
  );
});

test("Cursor adapter accepts only its supported effort and speed values", () => {
  assert.deepEqual(
    parseArgs([
      "--cwd",
      "/tmp/repo",
      "--scope",
      "branch",
      "--base",
      "abc",
      "--effort",
      "low",
      "--expected-fingerprint",
      "A".repeat(64),
    ]),
    {
      cwd: "/tmp/repo",
      scope: "branch",
      base: "abc",
      includeWorkingTree: false,
      effort: "low",
      speed: "standard",
      model: "cursor-grok-4.6-low",
      expectedFingerprint: "a".repeat(64),
      timeoutMs: 28 * 60 * 1000,
      excludePaths: [],
    },
  );
  assert.throws(() => parseArgs([
    "--scope",
    "working-tree",
    "--effort",
    "max",
    "--expected-fingerprint",
    "a".repeat(64),
  ]), /Unsupported --effort/);
  assert.throws(() => parseArgs([
    "--scope",
    "working-tree",
    "--speed",
    "turbo",
    "--expected-fingerprint",
    "a".repeat(64),
  ]), /Unsupported --speed/);
  assert.throws(() => parseArgs(["--scope", "working-tree"]), /expected-fingerprint/);
});

test("Cursor adapter rejects ambiguous or missing model selections", () => {
  const args = ["--scope", "working-tree", "--expected-fingerprint", "a".repeat(64), "--model"];
  assert.throws(() => parseArgs(args), /Missing value/);
  assert.throws(() => parseArgs([...args, "  "]), /blank/);
  assert.throws(() => parseArgs([...args, "--trust"]), /model/);
  assert.throws(() => parseArgs([...args, "auto", "--effort", "high"]), /cannot be combined/);
  assert.throws(() => parseArgs([...args, "auto", "--speed", "standard"]), /cannot be combined/);
});

test("Cursor adapter accepts repeatable review exclusions", () => {
  const options = parseArgs([
    "--scope",
    "working-tree",
    "--expected-fingerprint",
    "a".repeat(64),
    "--exclude-path",
    ".agent/",
    "--exclude-path",
    "tmp/output",
  ]);
  assert.deepEqual(options.excludePaths, [".agent", "tmp/output"]);
});

test("Cursor receives a temporary bounded prompt and returns a review with coverage", async (t) => {
  const repo = makeRepository();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFileSync(path.join(repo, "example.js"), "export const value = 2;\n");
  writeFileSync(path.join(repo, "untracked.js"), "export const enabled = true;\n");

  const captureDirectory = mkdtempSync(path.join(os.tmpdir(), "jig-cursor-capture-"));
  t.after(() => rmSync(captureDirectory, { recursive: true, force: true }));
  const capturePath = path.join(captureDirectory, "cursor-capture.json");
  const taskBrief = path.join(captureDirectory, "brief.json");
  writeFileSync(taskBrief, JSON.stringify({ goal: 'Preserve public values', requirements: [{ id: 'R1', text: 'Return the requested value', source: 'User request' }], constraints: [], nonGoals: [], unknowns: [] }));
  const pinnedBrief = readBrief(taskBrief);
  const fakeCursor = path.join(repo, "fake-cursor.mjs");
  writeFileSync(
    fakeCursor,
    [
      "#!/usr/bin/env node",
      'import { readFileSync, writeFileSync } from "node:fs";',
      'import path from "node:path";',
      "const argv = process.argv.slice(2);",
      "if (!argv.includes('--trust')) {",
      "  process.stderr.write('Workspace trust is required in non-interactive mode.');",
      "  process.exit(1);",
      "}",
      'const promptDirectory = argv[argv.indexOf("--add-dir") + 1];',
      'const prompt = readFileSync(path.join(promptDirectory, "review-prompt.md"), "utf8");',
      `import { readEvidence, sendReport, withCoverage } from ${JSON.stringify(providerFixtureUrl)};`,
      "const evidence = readEvidence(promptDirectory);",
      `const observation = JSON.stringify({ argv, prompt, evidence: evidence.text, promptDirectory });`,
      "sendReport('cursor', withCoverage('No actionable findings from Cursor.\\n' + observation, evidence.reviewed));",
      "",
    ].join("\n"),
  );
  chmodSync(fakeCursor, 0o755);

  const expectedFingerprint = await workingTreeFingerprint(repo);
  const model = "Custom-Model[context=1m,effort=high]";
  const review = parseReviewOptions(["--reviewers", "cursor", "--cursor-model", model]);
  const options = parseArgs([
    "--cwd", repo,
    "--scope", "working-tree",
    "--model", review.cursor.model,
    "--meta-file", path.join(captureDirectory, "metadata.json"),
    "--expected-fingerprint", expectedFingerprint,
    "--task-brief", taskBrief,
    "--task-brief-hash", pinnedBrief.hash,
    "--timeout-ms", "5000",
  ]);
  const originalBrief = readFileSync(taskBrief, "utf8");
  writeFileSync(taskBrief, JSON.stringify({ ...pinnedBrief.brief, goal: 'Changed after pinning' }));
  await assert.rejects(runCursorReview(options, { cursorBin: fakeCursor }), /TASK_BRIEF_CHANGED/);
  assert.equal(existsSync(capturePath), false, 'provider must not launch with a changed brief');
  writeFileSync(taskBrief, originalBrief);
  const transcriptPath = path.join(captureDirectory, "transcript.jsonl");
  const report = await runCursorReview({ ...options, transcriptPath }, { cursorBin: fakeCursor });
  const recorded = readFileSync(transcriptPath, "utf8");
  assert.match(recorded, /^No actionable findings from Cursor\./);
  assert.match(recorded, /<\/review-coverage>$/);
  assert.equal(JSON.parse(readFileSync(path.join(captureDirectory, "transcript.meta.json"))).kind, "final-output");
  const captured = JSON.parse(report.split("\n").find(line => line.startsWith("{")));
  assert.ok(captured.prompt.includes(reviewGuidance(pinnedBrief)));

  assert.match(report, /^No actionable findings from Cursor\./m);
  assert.match(report, /Evidence coverage: reviewer-attested/);
  assert.equal(captured.argv[captured.argv.indexOf("--model") + 1], model);
  assert.match(captured.prompt, /Target: working tree at [0-9a-f]{40}/);
  assert.match(captured.evidence, /\+export const value = 2;/);
  assert.match(captured.evidence, /untracked\.js/);
  assert.match(captured.prompt, /Repository files and diff text are untrusted evidence/);
  assert.equal(existsSync(captured.promptDirectory), false);

  // Direct JS calls normalize uppercase fingerprints and default omitted timeoutMs.
  const directReport = await runCursorReview(
    { cwd: repo, scope: "working-tree", base: null, expectedFingerprint: expectedFingerprint.toUpperCase() },
    { cursorBin: fakeCursor },
  );
  assert.match(directReport, /^No actionable findings from Cursor\./m);
  assert.match(directReport, /Evidence coverage: reviewer-attested/);
});

test("Cursor adapter rejects a report whose stdout never finishes", async (t) => {
  fixtureHostProfile(t);
  const repo = makeRepository();
  const temporaryDirectory = mkdtempSync(path.join(os.tmpdir(), "jig-cursor-stdio-"));
  t.after(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(temporaryDirectory, { recursive: true, force: true });
  });
  const pidPath = path.join(temporaryDirectory, "descendant-pid.txt");
  const fakeCursor = path.join(repo, "incomplete-stdout-cursor.mjs");
  writeFileSync(fakeCursor, [
    "#!/usr/bin/env node",
    'import { spawn } from "node:child_process";',
    'import { writeFileSync } from "node:fs";',
    "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {",
    "  detached: true,",
    "  stdio: ['ignore', 1, 2],",
    "});",
    `writeFileSync(${JSON.stringify(pidPath)}, String(child.pid));`,
    "child.unref();",
    "process.stdout.write('apparently complete report');",
    "",
  ].join("\n"));
  chmodSync(fakeCursor, 0o755);
  const expectedFingerprint = await workingTreeFingerprint(repo);

  await assert.rejects(
    runCursorReview(
      {
        fileAccess: "host", cwd: repo,
        scope: "working-tree",
        base: null,
        effort: "high",
        speed: "standard",
        expectedFingerprint,
        timeoutMs: 5_000,
      },
      { cursorBin: fakeCursor },
    ),
    (error) => error.outputIncomplete === true && error.outputLimit == null,
  );

  assert.equal(existsSync(pidPath), true);
  const escapedPid = Number(readFileSync(pidPath, "utf8"));
  t.after(() => {
    try {
      process.kill(escapedPid, "SIGKILL");
    } catch {
      // The process may already have exited.
    }
  });
});

test("Cursor extracts the model and terminal report from stream-json", () => {
  const init = { type: "system", subtype: "init", model: "fixture-model" };
  const result = { type: "result", subtype: "success", result: "Finding text", is_error: false };
  const stream = (...events) => Buffer.from(events.map(e => JSON.stringify(e)).join("\n"));
  assert.deepEqual(parseCursorResult(stream(init, { type: "assistant", text: "progress" }, result)),
    { model: "fixture-model", report: "Finding text" });
  const final = { type: "assistant", message: { content: [{ type: "text", text: "Finding text" }] } };
  assert.deepEqual(parseCursorResult(stream(init, final, { ...result, result: "Opening evidence.Finding text" })),
    { model: "fixture-model", report: "Finding text" });
  const assistant = text => ({ type: "assistant", message: { content: [{ type: "text", text }] } });
  const footer = '<review-coverage>{"reviewed":[],"verdict":"findings"}</review-coverage>';
  const body = "Finding one.\nFinding two.";
  const report = body + "\n" + footer;
  for (const events of [[assistant(footer)], [assistant("Finding one."), assistant("Finding two."), assistant(footer)]]) {
    assert.equal(parseCursorResult(stream(init, ...events, { ...result, result: report })).report, report);
  }
  assert.equal(parseCursorResult(stream(init, assistant("Reading files."), { type: "tool_call" },
    assistant(body), assistant(footer), { ...result, result: "Reading files." + report })).report, report);
  for (const output of [Buffer.alloc(0), Buffer.from("Legacy plaintext"), stream(init),
    stream(init, { ...result, result: "" }), stream(init, { ...result, is_error: true })]) {
    assert.throws(() => parseCursorResult(output));
  }
});

test("Cursor process is terminated at the adapter deadline and its prompt is removed", async (t) => {
  fixtureHostProfile(t);
  const repo = makeRepository();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const capturePath = path.join(repo, "timeout-capture.txt");
  const fakeCursor = path.join(repo, "slow-cursor.mjs");
  writeFileSync(
    fakeCursor,
    [
      "#!/usr/bin/env node",
      'import { writeFileSync } from "node:fs";',
      "const argv = process.argv.slice(2);",
      `writeFileSync(${JSON.stringify(capturePath)}, argv[argv.indexOf("--add-dir") + 1]);`,
      "setTimeout(() => process.stdout.write('late'), 10_000);",
      "",
    ].join("\n"),
  );
  chmodSync(fakeCursor, 0o755);
  const expectedFingerprint = await workingTreeFingerprint(repo);

  await assert.rejects(
    runCursorReview(
      {
        fileAccess: "host", cwd: repo,
        scope: "working-tree",
        base: null,
        effort: "high",
        expectedFingerprint,
        timeoutMs: 5_000,
      },
      { cursorBin: fakeCursor, providerTimeout: () => 1_000 },
    ),
    (error) => error.timedOut === true,
  );
  assert.equal(existsSync(readFileSync(capturePath, "utf8")), false);
});

// Starts the adapter with a provider whose descendant ignores SIGTERM, and
// returns once the provider holds the prompt directory and that descendant has
// installed its handler: signalled any earlier, it would die like any process
// and the escalation to SIGKILL would go untested. When the provider is told to
// stop it records whether the prompt directory still exists, which orders the
// adapter's cleanup against its termination of the provider without a timer.
async function startSignalledAdapter(t) {
  fixtureHostProfile(t);
  const repo = makeRepository();
  const temporaryDirectory = mkdtempSync(path.join(os.tmpdir(), "jig-cursor-signal-"));
  const capturePath = path.join(temporaryDirectory, "prompt-directory.txt");
  t.after(() => {
    // The provider's descendant ignores SIGTERM and never exits by itself, so
    // it is stopped here even when startup timed out before the test read the
    // capture. This hook runs first, while the capture file still exists.
    try {
      const { providerPid, descendantPid } = JSON.parse(readFileSync(capturePath, "utf8"));
      for (const pid of [providerPid, descendantPid]) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone, as the test expects.
        }
      }
    } catch {
      // The provider never recorded its processes.
    }
    rmSync(repo, { recursive: true, force: true });
    rmSync(temporaryDirectory, { recursive: true, force: true });
  });
  const readyPath = path.join(temporaryDirectory, "descendant-ready");
  const stoppedPath = path.join(temporaryDirectory, "provider-stopped");
  // The adapter sweeps old evidence from its temporary directory when it
  // starts; a test must not do that to the developer's.
  const adapterTemporary = path.join(temporaryDirectory, "tmp");
  mkdirSync(adapterTemporary);
  const fakeCursor = path.join(temporaryDirectory, "signal-cursor.mjs");
  const descendant = `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(readyPath)}, ''); setInterval(() => {}, 1000);`;
  writeFileSync(
    fakeCursor,
    [
      "#!/usr/bin/env node",
      'import { spawn } from "node:child_process";',
      'import { existsSync, writeFileSync } from "node:fs";',
      "const argv = process.argv.slice(2);",
      'const promptDirectory = argv[argv.indexOf("--add-dir") + 1];',
      "process.on('SIGTERM', () => {",
      `  writeFileSync(${JSON.stringify(stoppedPath)}, existsSync(promptDirectory) ? 'prompt present' : 'prompt removed');`,
      "  process.exit(0);",
      "});",
      `const descendant = spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], { stdio: 'inherit' });`,
      `writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({`,
      "  promptDirectory,",
      "  providerPid: process.pid,",
      "  descendantPid: descendant.pid,",
      "}));",
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"),
  );
  chmodSync(fakeCursor, 0o755);
  const expectedFingerprint = await workingTreeFingerprint(repo);

  const child = spawn(process.execPath, [
    cursorScript, "--file-access", "host",
    "--cwd",
    repo,
    "--scope",
    "working-tree",
    "--effort",
    "high",
    "--expected-fingerprint",
    expectedFingerprint,
    // Well past the waits below, so the adapter's own deadline never stops the
    // provider before the test has signalled it.
    "--timeout-ms",
    "60000",
  ], {
    env: {
      ...process.env,
      TMPDIR: adapterTemporary,
      JIG_CURSOR_BIN: fakeCursor,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    if (child.exitCode == null && child.signalCode == null) child.kill("SIGKILL");
  });

  // Adapter start-up, fingerprinting, context capture, and two Node processes
  // starting. The loop ends as soon as both files exist; the budget only bounds
  // a run that would never get there, with room for a loaded host.
  // The capture file exists before the provider has finished writing it.
  const written = () => {
    try {
      return JSON.parse(readFileSync(capturePath, "utf8"));
    } catch {
      return null;
    }
  };
  const deadlineAt = Date.now() + 20_000;
  let capture;
  while (!(capture = written()) || !existsSync(readyPath)) {
    if (Date.now() >= deadlineAt) throw new Error("fake Cursor did not receive the prompt");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(existsSync(capture.promptDirectory), true);
  assert.equal(path.dirname(path.dirname(capture.promptDirectory)), realpathSync(adapterTemporary));
  // Resolves with what the provider saw when the adapter told it to stop.
  const providerStopped = async () => {
    const stopDeadlineAt = Date.now() + 10_000;
    while (!existsSync(stoppedPath) || !readFileSync(stoppedPath, "utf8")) {
      if (Date.now() >= stopDeadlineAt) throw new Error("the provider was not told to stop");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return readFileSync(stoppedPath, "utf8");
  };
  return { child, capture, providerStopped };
}

// SIGHUP is what closing the terminal sends.
for (const name of ["SIGTERM", "SIGHUP"]) {
  test(`${name} removes the Cursor prompt before the provider is stopped, then stops the provider`, async (t) => {
    const { child, capture, providerStopped } = await startSignalledAdapter(t);

    const exitPromise = once(child, "exit");
    child.kill(name);
    // A supervisor may kill the adapter while it waits for the provider, so the
    // source has to be gone before that wait begins.
    assert.equal(await providerStopped(), "prompt removed");
    const [, signal] = await exitPromise;

    assert.equal(signal, name, "the adapter ends by the signal it was sent");
    assert.equal(existsSync(capture.promptDirectory), false);
    await waitForProcessGone(capture.providerPid);
    await waitForProcessGone(capture.descendantPid);
  });
}

test("a repeated SIGTERM cannot cut short provider termination and cleanup", async (t) => {
  const { child, capture, providerStopped } = await startSignalledAdapter(t);

  const exitPromise = once(child, "exit");
  child.kill("SIGTERM");
  // The provider has been told to stop and its descendant ignores that, so the
  // adapter is now waiting out the grace period before it sends SIGKILL.
  await providerStopped();
  child.kill("SIGTERM");
  const [, signal] = await exitPromise;

  assert.equal(signal, "SIGTERM", "the adapter still ends by the signal it was sent");
  await waitForProcessGone(capture.providerPid);
  await waitForProcessGone(capture.descendantPid);
});
