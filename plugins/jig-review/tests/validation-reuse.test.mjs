import "./fixtures/no-default-launcher.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { advance, createRun, status, submit, TERMINAL } from "../skills/review-fix-loop/scripts/review-fix-loop.mjs";
import { parseArgs } from "../skills/review-fix-loop/scripts/loop-options.mjs";
import { readJSON } from "../skills/review-fix-loop/scripts/run-store.mjs";
import { applicableValidation, checkInputsHash, unchangedInputsResult, validateContract } from "../skills/review-fix-loop/scripts/task-contract.mjs";

const contract = checks => ({ goal: "Export 2 with final notes", acceptanceCriteria: [{ id: "value", description: "Export 2 and finish the note" }],
  nonGoals: [], compatibilityConstraints: [], permittedBehaviorChanges: [], requiredValidation: checks });

test("declared inputs are repository-relative paths on validation checks only", () => {
  const check = inputs => contract([{ id: "unit", argv: ["true"], inputs }]);
  assert.deepEqual(validateContract(check(["src", "package.json"])).requiredValidation[0].inputs, ["src", "package.json"]);
  assert.deepEqual(validateContract(check(["."])).requiredValidation[0].inputs, ["."]);
  assert.equal(validateContract(contract([{ id: "unit", argv: ["true"] }])).requiredValidation[0].inputs, undefined);
  for (const inputs of [[], "src", ["src", "src"], [""], ["/etc"], ["../outside"], ["src/"], ["src/../lib"], [".git/config"], [7]]) {
    assert.throws(() => validateContract(check(inputs)), /inputs must be|Unsafe repository path/, JSON.stringify(inputs));
  }
  assert.throws(() => validateContract({ ...contract([{ id: "unit", argv: ["true"] }]),
    prerequisites: [{ id: "tool", argv: ["true"], inputs: ["src"] }] }), /Prerequisites cannot declare inputs/);
});

test("an input digest changes exactly when a declared path's content does", () => {
  const file = (blob, mode = 0o644) => ({ type: "file", blob, mode });
  const files = { "src/a.js": file("a"), "src/deep/b.js": file("b"), "srcs/c.js": file("c"), "README.md": file("r") };
  const check = { id: "unit", inputs: ["src"] };
  const digest = checkInputsHash(check, files);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(checkInputsHash({ id: "unit" }, files), null, "a check without inputs is never reusable");
  // Paths outside the declaration, including one that merely shares a prefix.
  assert.equal(checkInputsHash(check, { ...files, "README.md": file("changed"), "srcs/c.js": file("changed"), "new.txt": file("n") }), digest);
  assert.equal(checkInputsHash(check, { ...files, "README.md": null }), digest);
  for (const [reason, changed] of [
    ["content", { ...files, "src/a.js": file("edited") }],
    ["mode", { ...files, "src/a.js": file("a", 0o755) }],
    ["nested content", { ...files, "src/deep/b.js": file("edited") }],
    ["addition", { ...files, "src/new.js": file("n") }],
    ["deletion", { ...files, "src/deep/b.js": null }],
    ["kind", { ...files, "src/a.js": { type: "symlink", blob: "a", mode: 0o777 } }],
  ]) assert.notEqual(checkInputsHash(check, changed), digest, reason);
  assert.equal(checkInputsHash({ inputs: ["src/a.js"] }, { ...files, "src/deep/b.js": file("edited") }), checkInputsHash({ inputs: ["src/a.js"] }, files));
  assert.notEqual(checkInputsHash({ inputs: ["."] }, { ...files, "README.md": file("changed") }), checkInputsHash({ inputs: ["."] }, files));
  assert.equal(checkInputsHash({ inputs: ["src", "README.md"] }, files), checkInputsHash({ inputs: ["README.md", "src"] }, files), "order is not content");
});

test("an input that selects no file gives the check no digest, so it always executes", () => {
  const file = blob => ({ type: "file", blob, mode: 0o644 });
  const files = { "src/a.js": file("a"), "packages/app/src/b.js": file("b") };
  // A pattern, the wrong case, an ignored directory, and a path meant relative
  // to the check's cwd all select nothing; none may share one constant digest.
  for (const inputs of [["src/*.js"], ["Src"], ["dist"], ["app/src"], ["src", "dist"], ["src/a.js", "src/missing.js"]]) {
    assert.equal(checkInputsHash({ inputs }, files), null, JSON.stringify(inputs));
  }
  assert.equal(checkInputsHash({ inputs: ["src"] }, { ...files, "src/a.js": null }), null, "every declared file was deleted");
  assert.equal(checkInputsHash({ inputs: ["."] }, {}), null);
  assert.match(checkInputsHash({ inputs: ["src", "packages/app"] }, files), /^[0-9a-f]{64}$/);
});

test("only a check's latest execution can stand for unchanged inputs", () => {
  const files = { "src/a.js": { type: "file", blob: "a", mode: 0o644 }, "README.md": { type: "file", blob: "r", mode: 0o644 } };
  const check = { id: "unit", inputs: ["src"] }, inputsHash = checkInputsHash(check, files);
  const record = (assignmentId, extra = {}) => ({ purpose: "validation", checkId: "unit", assignmentId, execution: "completed", outcome: "succeeded", exitCode: 0, inputsHash, ...extra });
  const failure = { outcome: "failed", exitCode: 1 };
  const pass = record("1-validate");
  assert.equal(unchangedInputsResult([pass], check, files), pass);
  assert.equal(unchangedInputsResult([pass], check, { ...files, "README.md": { type: "file", blob: "edited", mode: 0o644 } }), pass);
  assert.equal(unchangedInputsResult([pass], check, { ...files, "src/a.js": { type: "file", blob: "edited", mode: 0o644 } }), null);
  assert.equal(unchangedInputsResult([], check, files), null);
  assert.equal(unchangedInputsResult([pass], { id: "unit" }, files), null, "no declared inputs");
  // Records of other checks and prerequisites do not count as this check's history.
  assert.equal(unchangedInputsResult([pass, record("2-validate", { checkId: "lint", ...failure }), record("3-validate", { purpose: "prerequisite", ...failure })], check, files), pass);
  // Any later execution withdraws the pass.
  for (const [reason, later] of [
    ["a failure on the same inputs", record("2-validate", failure)],
    // Recorded while the source drifted or during cleanup: no digest at all.
    ["a failure recorded without a digest", record("2-validate", { ...failure, inputsHash: undefined })],
    ["a pass recorded without a digest", record("2-validate", { inputsHash: undefined })],
    ["a pass on other inputs", record("2-validate", { inputsHash: "0".repeat(64) })],
    ["a timeout", record("2-validate", { outcome: "timed_out", exitCode: null, signal: "SIGKILL" })],
    ["an execution that never started", record("2-validate", { execution: "not_started", outcome: "failed", exitCode: 127 })],
  ]) assert.equal(unchangedInputsResult([pass, later], check, files), null, reason);
  const again = record("3-validate");
  assert.equal(unchangedInputsResult([pass, record("2-validate", failure), again], check, files), again);
});

test("a declaration admission would refuse gives no digest, even in a contract frozen before inputs existed", () => {
  const file = blob => ({ type: "file", blob, mode: 0o644 });
  const files = { "src/a.js": file("a"), "README.md": file("r") };
  // Releases before 0.22 kept unknown contract fields and resume never
  // re-admits a frozen contract, so these can reach the digest.
  for (const inputs of [[], "src", ["src", "src"], [""], ["/etc"], ["../src"], ["src/"], [".git"], [7], null]) {
    assert.equal(checkInputsHash({ id: "unit", inputs }, files), null, JSON.stringify(inputs));
    assert.equal(checkInputsHash({ id: "unit", inputs }, { ...files, "src/a.js": file("changed") }), null, JSON.stringify(inputs));
  }
  assert.match(checkInputsHash({ id: "unit", inputs: ["src"] }, files), /^[0-9a-f]{64}$/);
});

test("a declared-inputs binding stands only while the check's latest execution is the one it bound", () => {
  const record = (assignmentId, fields = {}) => ({ purpose: "validation", checkId: "unit", assignmentId, execution: "completed", outcome: "succeeded", exitCode: 0,
    fingerprint: "F", candidateHash: "A", inputsHash: "inputs-1", ...fields });
  const pass = record("1-validate");
  // Bound when the run reached contents B with unit's inputs unchanged.
  const declared = { assignmentId: "1-validate", status: "unaffected", basis: "declared-inputs", fingerprint: "F", candidateHash: "B" };
  const at = (records, candidateHash, reuse = [declared]) => applicableValidation(records, "unit", { fingerprint: "F", candidateHash, reuse });
  assert.equal(at([pass], "B"), pass);
  assert.equal(at([pass], "A", []), pass, "an execution proves the contents it ran on");
  assert.equal(at([pass], "C"), undefined);
  // Any later execution withdraws the binding; returning to B does not restore it.
  for (const [reason, later] of [
    ["a failure on changed inputs", record("2-validate", { candidateHash: "C", inputsHash: "inputs-2", outcome: "failed", exitCode: 1 })],
    ["a failure recorded without a digest while the source drifted", record("2-validate", { candidateHash: "C", inputsHash: undefined, outcome: "failed", exitCode: 1 })],
    ["a later pass, which can be bound afresh", record("2-validate", { candidateHash: "C" })],
  ]) assert.equal(at([pass, later], "B"), undefined, reason);
  // A triage binding is its own assessment and is unaffected.
  const assessed = { ...declared, basis: undefined };
  assert.equal(at([pass, record("2-validate", { candidateHash: "C", outcome: "failed", exitCode: 1 })], "B", [assessed]), pass);
  // The published copy of the bound execution is the same execution.
  const published = { ...pass, fingerprint: "G", candidateHash: "P", applied: true, reused: true, reuseBasis: "declared-inputs" };
  assert.equal(at([pass, published], "B"), published);
  assert.equal(applicableValidation([pass], "other", { fingerprint: "F", candidateHash: "B", reuse: [declared] }), undefined);
});

function isolatedAvailable() {
  return process.platform !== "linux" || spawnSync("bwrap", ["--unshare-net", "--ro-bind", "/", "/", "--", "true"]).status === 0;
}
// Checkout-mode checks also append their ID to a log outside the repository. An
// isolated check may write only inside its workspace and scratch (Seatbelt
// refuses anything else), so it logs nothing; its records still count.
const recorded = code => (id, calls) => [process.execPath, "-e",
  `const fs=require('node:fs');${calls ? `fs.appendFileSync(${JSON.stringify(calls)},${JSON.stringify(id + "\n")});` : ""}${code}`];
const valueIsTwo = "require('node:assert/strict').equal(require('./value.cjs'),2);";

async function fixture(t, checks, { args = [], config = {}, files = {} } = {}) {
  const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), "jig-validation-reuse-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const root = path.join(directory, "repo"), calls = path.join(directory, "checks.log");
  mkdirSync(path.join(root, "docs"), { recursive: true });
  const git = (...argv) => execFileSync("git", argv, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main"); git("config", "user.name", "Test"); git("config", "user.email", "test@example.invalid");
  writeFileSync(path.join(root, "value.cjs"), "module.exports = 1;\n");
  writeFileSync(path.join(root, "docs/note.txt"), "draft\n");
  for (const [name, content] of Object.entries(files)) writeFileSync(path.join(root, name), content);
  git("add", "."); git("commit", "-qm", "base");
  const run = await createRun({ cwd: root, options: parseArgs(["--max-rounds", "3", ...args]), config,
    contract: contract(checks.map(({ id, code, inputs }) => ({ id, argv: recorded(code)(id, config.validationMode === "isolated" ? null : calls), ...(inputs ? { inputs } : {}) }))) });
  t.after(() => rmSync(path.dirname(run.workspaceRoot), { recursive: true, force: true }));
  return { run, root, directory, git, reviews: [], triages: [],
    calls: () => existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [] };
}

// Respond from the assignment alone, as a fresh agent would: the value is
// repaired first, and the note is only reported once the value is right.
async function drive(f, { retry = false } = {}) {
  for (let n = 0; n < 800; n++) {
    const run = f.run = await advance(f.run.directory);
    if (TERMINAL.has(run.phase) && !status(run).waiting) return run;
    if (run.pending && !run.pending.command) {
      const a = run.pending.assignment;
      const valueRight = readFileSync(path.join(a.repository, "value.cjs"), "utf8").includes("= 2;");
      const noteRight = readFileSync(path.join(a.repository, "docs/note.txt"), "utf8") === "final\n";
      const required = a.contract.requiredValidation.map(check => check.id);
      let result;
      if (a.role === "review") {
        f.reviews.push(a);
        const findings = !valueRight ? [{ key: "value", path: "value.cjs", severity: "medium", title: "Wrong export", evidence: "Expected 2" }]
          : !noteRight ? [{ key: "note", path: "docs/note.txt", severity: "medium", title: "Draft note", evidence: "Expected the final note" }] : [];
        result = { complete: true, findings, acceptance: [{ criterionId: "value", status: valueRight && noteRight ? "satisfied" : "unsatisfied",
          evidence: "Read the export, the note, and the supplied receipts", validationIds: required }] };
      } else if (a.role === "repair") {
        const name = valueRight ? "docs/note.txt" : "value.cjs";
        writeFileSync(path.join(a.repository, name), valueRight ? "final\n" : "module.exports = 2;\n");
        result = { workspaceEdits: [{ path: name, reason: "Repair the reported defect", findingIds: a.findings.map(finding => finding.id) }] };
      } else {
        f.triages.push(a);
        const receipts = required.map(id => a.validationPending?.includes(id) ? undefined : a.validation.findLast(record => record.checkId === id
          && (record.fingerprint === a.fingerprint && record.candidateHash === a.contentHash
            || a.validationReuse?.some(reuse => reuse.assignmentId === record.assignmentId && reuse.fingerprint === a.fingerprint && reuse.candidateHash === a.contentHash))));
        const passed = receipts.every(record => record?.outcome === "succeeded"), failing = receipts.some(record => record && record.outcome !== "succeeded");
        if (retry && a.validationRetryAvailable) result = { validationRetry: { evidence: "The fixture marker was absent on the first execution and now exists; a full rerun is safe." } };
        else {
          const right = finding => finding.key === "value" ? valueRight : finding.key === "note" ? noteRight : valueRight && noteRight;
          // After a checkout change, a right file awaiting its checks is provisional.
          const pending = a.sourceChanges ? "needs-validation" : "actionable";
          result = { decisions: a.findings.map(finding => ({ id: finding.id, status: failing || !right(finding) ? "actionable" : passed ? "fixed" : pending,
            evidence: "Compared the files with the contract and the applicable receipts" })),
            ...(a.validationAssessment ? { validationImpact: a.validationAssessment.checks.map(check => ({ assignmentId: check.assignmentId, status: "unaffected",
              evidence: "The checkout change is the check's own receipt append, which no check reads" })) } : {}) };
          const actionable = result.decisions.filter(decision => decision.status === "actionable").map(decision => decision.id);
          if (actionable.length && a.recoveryContext?.signals.length) result.recovery = { diagnosis: "local-repair", strategy: "finish-the-remaining-file",
            evidence: "The remaining defect is confined to the file that is still wrong.", nextAction: "Correct the remaining file.", findingIds: actionable };
        }
      }
      await submit(run.directory, a.id, { assignmentId: a.id, fingerprint: a.fingerprint, ...result });
    }
    if (run.validationCycle?.job) await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail(`Run did not finish: ${JSON.stringify(status(f.run))}`);
}
const receipt = (assignment, id) => assignment.validationEvidence.checks.find(check => check.checkId === id).receipt;
const events = run => readFileSync(path.join(run.directory, "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));

const plan = [
  { id: "unit", code: valueIsTwo, inputs: ["value.cjs"] },
  { id: "docs", code: "require('node:assert/strict').ok(require('node:fs').existsSync('docs/note.txt'));", inputs: ["docs"] },
  { id: "plain", code: "" },
];
for (const [name, options] of [
  ["checkout edits", { args: ["--commit-mode", "none"] }],
  ["per-round commits", { args: ["--commit-mode", "per-round"] }],
  ["isolated candidates", { args: ["--commit-mode", "none"], config: { validationMode: "isolated" }, isolated: true }],
]) test(`${name}: a repair that leaves a check's declared inputs untouched does not rerun it`, async t => {
  if (options.isolated && !isolatedAvailable()) { t.skip("Bubblewrap/user namespaces unavailable"); return; }
  const f = await fixture(t, plan, options), done = await drive(f);
  assert.equal(done.phase, "CONVERGED", JSON.stringify(status(done)));
  assert.equal(done.round, 2);
  // Round one runs everything; round two changes only docs/, so unit is served
  // by its round-one pass while docs and the undeclared check run again.
  // An isolated command does not write the shared log; its records still count.
  if (options.isolated) assert.deepEqual(f.calls(), []);
  else assert.deepEqual(f.calls(), ["unit", "docs", "plain", "docs", "plain"]);
  const executed = id => done.validation.filter(record => record.checkId === id && !record.applied);
  assert.deepEqual(done.validation.filter(record => !record.applied).map(record => record.checkId), ["unit", "docs", "plain", "docs", "plain"]);
  assert.equal(new Set(done.validation.filter(record => !record.applied).map(record => record.assignmentId)).size, 5);
  assert.equal(executed("unit").length, 1);
  assert.match(executed("unit")[0].inputsHash, /^[0-9a-f]{64}$/);
  assert.equal(new Set(executed("docs").map(record => record.inputsHash)).size, 2, "each docs execution saw different inputs");
  assert.ok(executed("plain").every(record => record.inputsHash === undefined), "an undeclared check records no input digest");
  const bindings = done.validationReuse.filter(reuse => reuse.basis === "declared-inputs");
  assert.equal(bindings.length, 1);
  assert.equal(bindings[0].assignmentId, executed("unit")[0].assignmentId);
  assert.equal(bindings[0].inputsHash, executed("unit")[0].inputsHash);
  assert.deepEqual(events(done).filter(event => event.event === "validation-reused").map(({ checkId, assignmentId, basis }) => ({ checkId, assignmentId, basis })),
    [{ checkId: "unit", assignmentId: executed("unit")[0].assignmentId, basis: "declared-inputs" }]);
  // Terminal reviewers are told which receipt is reused and why; the reuse
  // keeps the original execution's identity rather than claiming a new one.
  const terminal = f.reviews.slice(-2);
  for (const review of terminal) {
    assert.equal(review.fingerprint, done.fingerprint.fingerprint);
    assert.deepEqual({ reused: receipt(review, "unit").reused, basis: receipt(review, "unit").reuseBasis, id: receipt(review, "unit").assignmentId, outcome: receipt(review, "unit").outcome },
      { reused: true, basis: "declared-inputs", id: executed("unit")[0].assignmentId, outcome: "succeeded" });
    for (const id of ["docs", "plain"]) assert.deepEqual({ reused: receipt(review, id).reused, basis: receipt(review, id).reuseBasis }, { reused: false, basis: undefined }, id);
    // It names the state its command ran on, also after isolated publication
    // copied the result under the published checkout's fingerprint.
    assert.deepEqual({ fingerprint: receipt(review, "unit").fingerprint, candidateHash: receipt(review, "unit").candidateHash },
      { fingerprint: executed("unit")[0].fingerprint, candidateHash: executed("unit")[0].candidateHash });
    assert.match(review.instructions, /reuseBasis declared-inputs/);
    assert.deepEqual(review.contract.requiredValidation.map(check => check.inputs), [["value.cjs"], ["docs"], undefined]);
  }
  // Triage sees the same reuse on the wire: as a binding for the validated
  // contents, or, once an isolated candidate is published under a new
  // fingerprint, on the published copy of the original result.
  const triage = f.triages.at(-1);
  if (options.isolated) assert.ok(triage.validation.some(record => record.checkId === "unit" && record.applied && record.reused === true
    && record.reuseBasis === "declared-inputs" && record.fingerprint === triage.fingerprint && record.assignmentId === executed("unit")[0].assignmentId));
  else assert.ok(triage.validationReuse.some(reuse => reuse.basis === "declared-inputs" && reuse.assignmentId === executed("unit")[0].assignmentId));
  assert.ok(done.reports.every(report => report.fingerprint === done.fingerprint.fingerprint));
});

// The wrapper above already binds fs.
const flaky = marker => `if(!fs.existsSync(${JSON.stringify(marker)})){fs.writeFileSync(${JSON.stringify(marker)},'ready');console.error('fixture not ready');process.exit(1);}`;

test("a failed check is executed again even when its declared inputs are unchanged", async t => {
  const marker = path.join(realpathSync(mkdtempSync(path.join(os.tmpdir(), "jig-reuse-marker-"))), "ready");
  t.after(() => rmSync(path.dirname(marker), { recursive: true, force: true }));
  const f = await fixture(t, [{ id: "unit", code: valueIsTwo, inputs: ["value.cjs"] }, { id: "strict", code: flaky(marker), inputs: ["value.cjs"] }],
    { args: ["--commit-mode", "none"] });
  const done = await drive(f);
  assert.equal(done.phase, "CONVERGED", JSON.stringify(status(done)));
  // Round two edits only docs/: unit's pass is reused, while strict, whose last
  // result on the same inputs is a failure, has to run again.
  assert.deepEqual(f.calls(), ["unit", "strict", "strict"]);
  const strict = done.validation.filter(record => record.checkId === "strict");
  assert.deepEqual(strict.map(record => record.exitCode), [1, 0]);
  assert.equal(strict[0].inputsHash, strict[1].inputsHash);
  assert.deepEqual(done.validationReuse.filter(reuse => reuse.basis === "declared-inputs").map(reuse => done.validation.find(record => record.assignmentId === reuse.assignmentId).checkId), ["unit"]);
});

test("a validation retry executes the whole plan, including checks with unchanged declared inputs", async t => {
  const marker = path.join(realpathSync(mkdtempSync(path.join(os.tmpdir(), "jig-reuse-marker-"))), "ready");
  t.after(() => rmSync(path.dirname(marker), { recursive: true, force: true }));
  const f = await fixture(t, [{ id: "stable", code: valueIsTwo, inputs: ["value.cjs"] }, { id: "flaky", code: flaky(marker), inputs: ["value.cjs"] }],
    { args: ["--commit-mode", "none"] });
  const done = await drive(f, { retry: true });
  assert.equal(done.phase, "CONVERGED", JSON.stringify(status(done)));
  assert.ok(done.validationRetry?.evidence);
  // The retry reruns stable although its inputs match its earlier pass. Round
  // two then touches only docs/, and both latest passes are reused.
  assert.deepEqual(f.calls(), ["stable", "flaky", "stable", "flaky"]);
  assert.deepEqual(events(done).filter(event => event.event === "validation-reused").map(event => event.checkId), ["stable", "flaky"]);
  const last = id => done.validation.findLast(record => record.checkId === id).assignmentId;
  assert.deepEqual(done.validationReuse.filter(reuse => reuse.basis === "declared-inputs").map(reuse => reuse.assignmentId), [last("stable"), last("flaky")]);
});

test("runs without declared inputs execute every check after every repair", async t => {
  const f = await fixture(t, plan.map(({ inputs, ...check }) => check), { args: ["--commit-mode", "none"] }), done = await drive(f);
  assert.equal(done.phase, "CONVERGED", JSON.stringify(status(done)));
  assert.deepEqual(f.calls(), ["unit", "docs", "plain", "unit", "docs", "plain"]);
  assert.equal(done.validationReuse, undefined);
  assert.ok(done.validation.every(record => record.inputsHash === undefined));
  assert.equal(readJSON(path.join(done.directory, "validation.json")).length, 6);
});

test("a check validation had not reached keeps its declared-inputs pass across a mid-cycle checkout change", async t => {
  // writer declares no inputs and runs first. Once the note is final it appends
  // to a tracked file, so round two's cycle accepts a checkout change before it
  // reaches unit, which only reads value.cjs and passed in round one.
  const writer = "if(fs.readFileSync('docs/note.txt','utf8')==='final\\n')fs.appendFileSync('receipts.jsonl',JSON.stringify({check:'writer'})+'\\n');";
  const f = await fixture(t, [{ id: "writer", code: writer }, { id: "unit", code: valueIsTwo, inputs: ["value.cjs"] }],
    { args: ["--commit-mode", "none"], files: { "receipts.jsonl": "" } });
  const done = await drive(f);
  assert.equal(done.phase, "CONVERGED", JSON.stringify(status(done)));
  assert.equal(done.round, 2);
  // Triage was offered only writer's result; unit is served by its round-one
  // pass instead of being forced to run again.
  assert.deepEqual(f.calls(), ["writer", "unit", "writer"]);
  assert.equal(done.sourceReconciliations.length, 1);
  assert.ok(done.sourceReconciliations[0].validationOnly);
  const unit = done.validation.filter(record => record.checkId === "unit");
  assert.equal(unit.length, 1);
  assert.ok(done.validationReuse.some(reuse => reuse.basis === "declared-inputs" && reuse.assignmentId === unit[0].assignmentId
    && reuse.fingerprint === done.fingerprint.fingerprint));
  assert.equal(readFileSync(path.join(f.root, "receipts.jsonl"), "utf8").trim().split("\n").length, 1);
});
