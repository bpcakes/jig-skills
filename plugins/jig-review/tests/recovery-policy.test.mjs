import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createWorkingTreeRun as createRun } from "./fixtures/working-tree-loop.mjs";
import { advance, answer, runUntilBoundary, status, submit, TERMINAL } from "../skills/review-fix-loop/scripts/review-fix-loop.mjs";
import { resultFile } from "../skills/review-fix-loop/scripts/run-store.mjs";
import { parseArgs } from "../skills/review-fix-loop/scripts/loop-options.mjs";
import { reviewAssignment } from "../skills/review-fix-loop/scripts/provider-bridge.mjs";
import { resultSchema } from "../skills/review-fix-loop/scripts/assignment-schema.mjs";
import { commandEnvironment } from "../skills/review-fix-loop/scripts/job-runtime.mjs";
import { currentAdjudication, findingAnchor, recordRecovery, recoveryContext, recoveryDecision, signalRecovery } from "../skills/review-fix-loop/scripts/recovery-policy.mjs";

function unitRun() {
  return { id: "run", round: 2, pass: 3, contractHash: "contract", expected: { contentHash: "source" }, mutations: [], validation: [],
    ledger: { f: { id: "f", key: "claim", path: "source.js", evidence: "original claim", status: "actionable", history: [] } } };
}
test("signals survive resume and disappear from pending context only after a recorded diagnosis", () => {
  let run = unitRun();
  signalRecovery(run, "oscillation", ["f"], "patch/round-2.json");
  run = JSON.parse(JSON.stringify(run));
  signalRecovery(run, "oscillation", ["f"], "patch/round-2.json");
  assert.equal(recoveryContext(run).signals.length, 1);
  recordRecovery(run, { signalIds: [run.recoverySignals[0].id] });
  assert.equal(recoveryContext(run).signals.length, 0);
  assert.equal(run.recoverySignals.length, 1);
});
test("removing recovery history permits a repeated strategy; retaining it rejects the same failed strategy", () => {
  const run = unitRun(), assignment = { id: "triage", fingerprint: "fp", contentHash: "source" };
  const decision = { diagnosis: "wrong-design", strategy: "move-validation-to-owner", findingIds: ["f"], evidence: "Boundary probe", nextAction: "Owner validates before publishing" };
  const dispositions = [{ id: "f", status: "actionable" }];
  const first = recoveryDecision(run, decision, assignment, dispositions, () => true);
  assert.equal(first.route, "reimplement");
  recordRecovery(run, first);
  run.expected.contentHash = "changed-source";
  assert.throws(() => recoveryDecision(run, decision, assignment, dispositions, () => true), /strategy already failed/);
  assert.equal(recoveryDecision({ ...run, recoveries: [] }, decision, assignment, dispositions, () => true).route, "reimplement");
  assert.equal(recoveryDecision(run, { ...decision, strategy: "serialize-publication-at-owner" }, assignment, dispositions, () => true).route, "reimplement");
});
test("noise routing cannot lower the threshold or waive required gates", () => {
  const run = unitRun(), assignment = { id: "triage" };
  const decision = { diagnosis: "reviewer-noise", findingIds: ["f"], evidence: "Unrelated optional assertion", nextAction: "Track later" };
  assert.throws(() => recoveryDecision(run, decision, assignment, [{ id: "f", status: "actionable" }], () => true), /cannot defer/);
  assert.equal(recoveryDecision(run, decision, assignment, [{ id: "f", status: "actionable" }], () => false).route, "follow-up");
  run.ledger.f.required = true;
  assert.throws(() => recoveryDecision(run, decision, assignment, [{ id: "f", status: "rejected" }], () => true), /cannot defer/);
});
test("a flat finding count can accompany real progress, but productive labels cannot bypass oscillation", () => {
  const run = unitRun(), assignment = { id: "triage", contentHash: "stage-1" };
  const decision = { diagnosis: "productive", strategy: "complete-stages", findingIds: ["f"],
    evidence: "Stage 1 is complete; three remain", nextAction: "Complete the next stage" };
  const dispositions = [{ id: "f", status: "actionable" }];
  recordRecovery(run, recoveryDecision(run, decision, assignment, dispositions, () => true));
  assert.throws(() => recoveryDecision(run, decision, assignment, dispositions, () => true), /new progress evidence/);
  const progressed = { ...decision, evidence: "Stage 2 is complete; two remain" };
  assert.equal(recoveryDecision(run, progressed, { ...assignment, contentHash: "stage-2" }, dispositions, () => true).route, "repair");
  signalRecovery(run, "oscillation", ["f"], "An already attempted state returned");
  assert.throws(() => recoveryDecision(run, progressed, { ...assignment, contentHash: "stage-2" }, dispositions, () => true), /cannot waive/);
});
for (const diagnosis of ["local-repair", "wrong-design"]) test(`productive continuation retains a strategy selected by ${diagnosis}`, () => {
  const run = unitRun(), assignment = { id: "triage", contentHash: "stage-0" };
  const dispositions = [{ id: "f", status: "actionable" }];
  const decision = { diagnosis, strategy: "complete-stages", findingIds: ["f"], evidence: "Use the staged correction", nextAction: "Complete stage 1" };
  recordRecovery(run, recoveryDecision(run, decision, assignment, dispositions, () => true));
  const progress = { ...decision, diagnosis: "productive", evidence: "Stage 1 is validated; continue to stage 2" };
  assert.equal(recoveryDecision(run, progress, { ...assignment, contentHash: "stage-1" }, dispositions, () => true).route, "repair");
  assert.throws(() => recoveryDecision(run, progress, assignment, dispositions, () => true), /new progress evidence/);
  signalRecovery(run, "no-change", ["f"], "The attempted stage did not change source");
  recordRecovery(run, recoveryDecision(run, { ...decision, strategy: "replace-stage-boundary" }, assignment, dispositions, () => true));
  assert.equal(recoveryContext(run).signals.length, 0);
  assert.throws(() => recoveryDecision(run, progress, { ...assignment, contentHash: "stage-2" }, dispositions, () => true), /cannot waive/,
    "An abandoned strategy cannot be revived by a productive label after another strategy consumes its failure signal");
});
for (const verdict of ["upheld", "rejected", "needs-input"]) test(`an applicable ${verdict} verdict prevents another adjudication`, () => {
  const run = unitRun(), finding = run.ledger.f;
  finding.history.push({ status: "rejected", evidence: "Earlier rejection rationale" });
  run.adjudications = [{ findingId: "f", anchor: findingAnchor(run, finding), verdict }];
  const decision = { diagnosis: "disputed-finding", findingIds: ["f"], evidence: "Same claim again", nextAction: "Ask another judge" };
  assert.throws(() => recoveryDecision(run, decision, { id: "triage" }, [], () => true), /applicable adjudication is binding/);
  run.expected.contentHash = "changed source";
  assert.equal(recoveryDecision(run, decision, { id: "triage" }, [], () => true).route, "adjudicate");
});
test("judge decisions bind exact claim evidence and source, not the finding ID forever", () => {
  const run = unitRun(), finding = run.ledger.f;
  run.adjudications = [{ findingId: "f", anchor: findingAnchor(run, finding), verdict: "rejected" }];
  assert.equal(currentAdjudication(run, finding).verdict, "rejected");
  finding.title = "A different causal claim";
  assert.equal(currentAdjudication(run, finding), undefined);
  delete finding.title;
  finding.evidence = "New reproduction disproves the earlier assumption";
  assert.equal(currentAdjudication(run, finding), undefined);
  finding.evidence = "original claim";
  run.expected.contentHash = "changed caller";
  assert.equal(currentAdjudication(run, finding), undefined);
  run.expected.contentHash = "source";
  run.answers = [{ questionId: "q1", answer: "The public contract must retain compatibility" }];
  assert.equal(currentAdjudication(run, finding), undefined);
  run.answers = [];
  finding.history.push({ event: "adjudication-reopened", evidence: "A production caller disproves the assumed contract" });
  finding.reportEvidence = "original claim";
  assert.equal(currentAdjudication(run, finding), undefined, "A repeated old report must not erase newer research evidence");
});

test("partial recovery cannot consume a signal for an unrelated actionable failure", () => {
  const run = unitRun();
  run.ledger.g = { ...run.ledger.f, id: "g", key: "other" };
  signalRecovery(run, "oscillation", ["g"], "second attempted state");
  const decision = recoveryDecision(run, { diagnosis: "local-repair", strategy: "fix-first-boundary", findingIds: ["f"],
    evidence: "First boundary is independently repairable", nextAction: "Fix it" }, { id: "triage" },
  [{ id: "f", status: "actionable" }, { id: "g", status: "actionable" }], () => true);
  recordRecovery(run, decision);
  assert.equal(recoveryContext(run).signals.length, 1);
});

async function fixture(t, args = [], config = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "jig-recovery-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...argv) => execFileSync("git", argv, { cwd: root, stdio: "pipe" });
  git("init", "-q", "-b", "main"); git("config", "user.name", "Test"); git("config", "user.email", "test@example.invalid");
  writeFileSync(path.join(root, "value.txt"), "-1"); git("add", "."); git("commit", "-qm", "base");
  writeFileSync(path.join(root, "value.txt"), "0");
  const contract = { goal: "Complete four stages", nonGoals: [], compatibilityConstraints: [], permittedBehaviorChanges: ["Complete stages"],
    acceptanceCriteria: [{ id: "stages", description: "All four stages complete" }],
    requiredValidation: [{ id: "unit", argv: [process.execPath, "-e", "require('node:assert/strict').ok(Number(require('node:fs').readFileSync('value.txt','utf8')) >= 0)"] }] };
  const run = await createRun({ cwd: root, options: parseArgs(args), config: { reviewConcurrency: 1, ...config }, contract });
  t.after(() => rmSync(path.dirname(run.workspaceRoot), { recursive: true, force: true }));
  return run;
}
async function drive(run, options = {}) {
  for (let i = 0; i < 100; i++) {
    run = await runUntilBoundary(run.directory);
    if (TERMINAL.has(run.phase)) return run;
    const a = run.pending.assignment;
    const value = Number(readFileSync(path.join(a.repository, "value.txt"), "utf8"));
    let result;
    if (a.role === "review") result = { complete: true,
      findings: [1, 2, 3, 4].filter(n => n > value).map(n => ({ key: `stage-${n}`, path: "value.txt", severity: "medium", title: `Stage ${n} incomplete`, evidence: `Current stage ${value} is below ${n}` })),
      acceptance: [{ criterionId: "stages", status: value === 4 ? "satisfied" : "unsatisfied", evidence: `Source completes ${value} stages`, validationIds: ["unit"] }] };
    else if (a.role === "triage") {
      result = { decisions: a.findings.map(f => ({ id: f.id,
        status: (f.required ? value === 4 : Number(f.key.slice(6)) <= value) ? "fixed" : "actionable", evidence: `Verified source stage ${value} and required receipts` })) };
      if (a.recoveryContext.signals.some(s => ["oscillation", "no-change"].includes(s.kind)) && !options.omitDiagnosis) {
        result.recovery = { diagnosis: "wrong-design", strategy: "complete-required-stages-together",
          evidence: "The two partial states alternated; the retained patch proves the prior approach cannot finish.",
          nextAction: "Use the contract's final stage 4 and preserve prior attempts as constraints.",
          findingIds: result.decisions.filter(d => d.status === "actionable").map(d => d.id) };
      }
    } else {
      const next = options.oscillate && run.round === 2 ? 0
        : options.oscillate && run.round > 2 ? options.repeatStrategy ? value : 4 : value + 1;
      if (options.oscillate && run.round === 3) {
        assert.equal(value, 1, "The oscillating inline proposal must not overwrite the checkout");
        assert.equal(a.recovery.route, "reimplement");
      }
      result = { edits: [{ path: "value.txt", content: String(next), reason: "Complete required stages", findingIds: a.findings.map(f => f.id) }] };
    }
    await submit(run.directory, a.id, { assignmentId: a.id, fingerprint: a.fingerprint, ...result });
  }
  assert.fail("Recovery did not reach a boundary");
}
test("productive repairs can converge on the fourth round without resetting history", async t => {
  const run = await drive(await fixture(t));
  assert.equal(run.phase, "CONVERGED", JSON.stringify(run.outcome));
  assert.equal(run.round, 4);
  assert.equal(run.assignmentAttempts.filter(a => a.role === "repair").length, 4);
  assert.equal(run.reports.length, 2);
  assert.deepEqual(run.recoverySignals ?? [], []);
  assert.deepEqual(run.recoveries ?? [], []);
});
async function continueRecoveredStages(run, diagnosis, failValidation = false) {
  for (let n = 0; n < 80; n++) {
    run = await runUntilBoundary(run.directory);
    if (TERMINAL.has(run.phase)) return run;
    const a = run.pending.assignment, value = Number(readFileSync(path.join(a.repository, "value.txt"), "utf8"));
    let result;
    if (a.role === "review") result = { complete: true,
      findings: value < 4 ? [{ key: "all-stages", path: "value.txt", severity: "medium", title: "Incomplete stages", evidence: "All four stages are required" }] : [],
      acceptance: [{ criterionId: "stages", status: value === 4 ? "satisfied" : "unsatisfied", evidence: `Source completes ${value} stages`, validationIds: ["unit"] }] };
    else if (a.role === "triage") {
      result = { decisions: a.findings.map(f => ({ id: f.id, status: value === 4 ? "fixed" : "actionable", evidence: `Stage ${value} is complete; ${4 - value} remain` })) };
      if (a.recoveryContext.signals.length && result.decisions.some(d => d.status === "actionable")) result.recovery = {
        diagnosis: a.recoveryContext.decisions.length ? "productive" : diagnosis, strategy: "complete-stages-sequentially",
        findingIds: result.decisions.filter(d => d.status === "actionable").map(d => d.id),
        evidence: `Source stage ${value} and current checks support the next stage`, nextAction: "Complete the next stage while retaining completed stages" };
    } else result = { edits: [{ path: "value.txt", content: String(run.round === 1 ? value : failValidation ? -2 : value + 1),
      reason: "Complete the next stage", findingIds: a.findings.map(f => f.id) }] };
    await submit(run.directory, a.id, { assignmentId: a.id, fingerprint: a.fingerprint, ...result });
  }
  assert.fail("Recovered strategy did not reach a terminal outcome");
}
for (const diagnosis of ["local-repair", "wrong-design"]) test(`${diagnosis} can continue productively through multiple validated stages`, async t => {
  const run = await continueRecoveredStages(await fixture(t), diagnosis);
  assert.equal(run.phase, "CONVERGED", JSON.stringify(run.outcome));
  assert.equal(run.round, 5);
  assert.deepEqual(run.recoveries.filter(r => r.strategy).map(r => r.diagnosis), [diagnosis, "productive", "productive", "productive"]);
  assert.equal(new Set(run.recoveries.filter(r => r.strategy).map(r => r.strategy)).size, 1);
});
test("a productive label cannot bypass failed validation of a recovered strategy", async t => {
  const run = await continueRecoveredStages(await fixture(t), "wrong-design", true);
  assert.equal(run.phase, "BLOCKED", JSON.stringify(run.outcome));
  assert.equal(run.round, 2);
  assert.match(run.outcome.reason, /successful validation of the current published source/);
});
test("an explicit three-round budget parks the same workload with all evidence retained", async t => {
  const run = await drive(await fixture(t, ["--max-rounds", "3"]));
  assert.equal(run.phase, "ROUND_LIMIT", JSON.stringify(run.outcome));
  assert.equal(run.round, 3); assert.equal(status(run).recovery.diagnosis, "budget");
  assert.equal(status(run).runId, status(run).recovery.runId, "Orchestration registers the same identity before and after recovery");
  assert.equal(readFileSync(path.join(run.root, "value.txt"), "utf8"), "3");
});
test("oscillation routes to a different design and resumes without publishing the failed proposal", async t => {
  const run = await drive(await fixture(t), { oscillate: true });
  assert.equal(run.phase, "CONVERGED", JSON.stringify(run.outcome));
  assert.equal(run.round, 3);
  assert.ok(existsSync(path.join(run.directory, "patches", "round-2-stalled.json")));
  assert.ok(run.recoveries.some(r => r.route === "reimplement"));
});
for (const [name, options] of [["missing diagnosis", { omitDiagnosis: true }], ["repeated failed strategy", { repeatStrategy: true }]]) {
  test(`${name} cannot spin indefinitely after oscillation`, async t => {
    const run = await drive(await fixture(t), { oscillate: true, ...options });
    assert.equal(run.phase, "BLOCKED", JSON.stringify(run.outcome));
    assert.ok(run.round <= 3);
    assert.match(run.outcome.reason, options.omitDiagnosis ? /diagnosis/ : /strategy already failed/);
    assert.ok(existsSync(path.join(run.directory, "patches", "round-2-stalled.json")));
  });
}

function disputedReport(value, omitClaim = false) {
  return { complete: true, findings: [
    ...(value === 4 ? [] : [{ key: "stage-4", path: "value.txt", severity: "medium", title: "Stage incomplete", evidence: "All four stages are required" }]),
    ...(omitClaim ? [] : [{ key: "noise", path: "value.txt", severity: "low", title: "Disputed claim", evidence: "Claim about a consumer contract" }])],
  acceptance: [{ criterionId: "stages", status: value === 4 ? "satisfied" : "unsatisfied", evidence: "Inspected stage and receipt", validationIds: ["unit"] }] };
}
for (const scenario of ["reopen", "unavailable", "repeat-upheld", "repeat-rejected", "fixed-upheld", "provisional-upheld",
  "pre-existing-upheld", "newly-introduced-upheld"]) test(`dispute lifecycle: ${scenario}`, async t => {
  const available = scenario !== "unavailable", repeat = scenario.startsWith("repeat-"), fixedUpheld = scenario === "fixed-upheld";
  const provisionalUpheld = scenario === "provisional-upheld", newUpheld = scenario === "newly-introduced-upheld";
  const resolvesUpheld = fixedUpheld || provisionalUpheld || newUpheld;
  const directory = mkdtempSync(path.join(os.tmpdir(), "jig-judge-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const adapter = path.join(directory, "judge.mjs"), log = path.join(directory, "calls.jsonl");
  writeFileSync(adapter, `import { readFileSync, appendFileSync } from 'node:fs';
const chunks = []; for await (const c of process.stdin) chunks.push(c);
const a = JSON.parse(Buffer.concat(chunks));
appendFileSync(process.argv[2], JSON.stringify({role:a.role, provider:a.provider, hasReports:!!a.reports})+'\\n');
const report = ${disputedReport.toString()};
const contents = readFileSync(a.repository+'/value.txt','utf8'), value = Number(contents);
const result = a.role === 'adjudicate' ? {verdicts:a.findings.map(f=>({findingId:f.id,verdict:${JSON.stringify(scenario.endsWith("upheld") ? "upheld" : "rejected")},evidence:'Independent consumer probe establishes the claim verdict'}))} : report(value, ${provisionalUpheld} && contents.endsWith('\\n'));
process.stdout.write(JSON.stringify({assignmentId:a.id,fingerprint:a.fingerprint,...result}));`);
  let run = await fixture(t, available ? ["--reviewers", "codex,claude"] : [], available ? {
    reviewers: [{ id: "codex" }, { id: "claude", command: [process.execPath, adapter, log] }],
  } : {});
  let reopened = false, drifted = false;
  for (let n = 0; n < 40; n++) {
    run = await runUntilBoundary(run.directory);
    if (provisionalUpheld && run.adjudications?.length) {
      const finding = Object.values(run.ledger).find(f => f.key === "noise");
      assert.equal(currentAdjudication(run, finding)?.verdict, "upheld");
      assert.notEqual(finding.status, "fixed", "Validation must not resolve the still-applicable upheld claim, even before final triage");
    }
    if (TERMINAL.has(run.phase)) break;
    const a = run.pending.assignment;
    const contents = readFileSync(path.join(a.repository, "value.txt"), "utf8"), value = Number(contents);
    let result;
    // A later review's silence cannot resolve the still-bound upheld claim.
    if (a.role === "review") result = disputedReport(value, provisionalUpheld && contents.endsWith("\n"));
    else if (a.role === "repair") result = { edits: [{ path: "value.txt", content: "4", reason: "Complete required stages", findingIds: a.findings.map(f => f.id) }] };
    else if (a.adjudications.length && (fixedUpheld || provisionalUpheld)) {
      if (provisionalUpheld) assert.ok(a.sourceChanges, "Exercise provisional validation after source reconciliation and adjudication");
      result = { decisions: a.findings.map(f => ({ id: f.id, status: provisionalUpheld ? "needs-validation" : "fixed",
        evidence: provisionalUpheld ? "Assert a provisional fix on the same source just upheld by the judge; validate it next"
          : "Required validation already passes; claim fixed without changing source or claim evidence" })) };
    } else if (a.adjudications.length && (scenario === "pre-existing-upheld" || newUpheld)) {
      result = { decisions: a.findings.map(f => f.key === "noise"
        ? { id: f.id, status: "deferred", riskProfile: "happy-path", origin: newUpheld ? "newly-introduced" : "pre-existing",
          valueProfile: newUpheld ? "questionable" : "worth-fixing", evidence: newUpheld
            ? "Attempt to set aside an upheld regression by lowering its fix value."
            : "The judge confirmed the consumer defect. The same consumer also fails at the base with the same inputs." }
        : { id: f.id, status: "fixed", evidence: "Stage four is complete and validated." }) };
    } else if (a.adjudications.length && repeat) {
      result = { decisions: a.findings.map(f => ({ id: f.id,
        status: f.key === "noise" ? scenario === "repeat-upheld" ? "actionable" : "rejected" : "fixed", evidence: "Same source, claim and validated stages" })),
      recovery: { diagnosis: "disputed-finding", findingIds: a.findings.filter(f => f.key === "noise").map(f => f.id),
        evidence: "Unchanged claim disputed again", nextAction: "Ask another judge" } };
    } else if (a.adjudications.length && !reopened) {
      reopened = true;
      result = { reopen: { findingId: a.findings.find(f => f.key === "noise").id, evidence: "A newly located production caller changes the contract assumption; inspect its boundary probe" } };
    } else {
      result = { decisions: a.findings.map(f => ({ id: f.id, status: f.key === "noise" ? "rejected" : value === 4 ? "fixed" : "actionable",
        evidence: f.key === "noise" ? "Consumer evidence disproves the reported claim" : "Source and required checks verify the stage" })) };
      if (a.recoveryContext.signals.some(s => s.kind === "rejection-disputed") && !a.adjudications.length) {
        result.recovery = { diagnosis: "disputed-finding", findingIds: a.findings.filter(f => f.key === "noise").map(f => f.id),
          evidence: "Independent review re-raised the rejected claim; compare its evidence", nextAction: "Adjudicate the contract using an independent provider" };
        if (provisionalUpheld && !drifted) {
          // The new source is reconciled before the judge; its verdict must bind before validation too.
          writeFileSync(path.join(a.repository, "value.txt"), "4\n");
          drifted = true;
        }
      }
    }
    await submit(run.directory, a.id, { assignmentId: a.id, fingerprint: a.fingerprint, ...result });
  }
  assert.equal(run.phase, repeat || resolvesUpheld ? "BLOCKED" : available ? "CONVERGED" : "RECOVERY_REQUIRED", JSON.stringify(run.outcome));
  assert.equal(run.round, 1);
  if (provisionalUpheld) assert.ok(drifted);
  if (repeat || resolvesUpheld) {
    assert.match(run.outcome.reason, resolvesUpheld ? /Triage cannot override a current adjudication/ : /applicable adjudication is binding/);
    assert.equal(run.adjudications.length, 1);
    assert.equal(run.adjudications[0].verdict, resolvesUpheld ? "upheld" : scenario.slice(7));
    assert.equal(currentAdjudication(run, Object.values(run.ledger).find(f => f.key === "noise")).verdict, run.adjudications[0].verdict);
    assert.equal(readFileSync(log, "utf8").trim().split("\n").map(JSON.parse).filter(c => c.role === "adjudicate").length, 1);
    assert.equal(Object.values(run.ledger).flatMap(f => f.history).filter(h => h.event === "adjudication-reopened").length, 0);
  } else if (scenario === "pre-existing-upheld") {
    assert.equal(run.adjudications.length, 1);
    const [deferred] = status(run).deferredFindings;
    assert.equal(deferred.valueProfile, "worth-fixing");
    assert.equal(currentAdjudication(run, run.ledger[deferred.id]).verdict, "upheld");
  } else if (available) {
    assert.equal(run.adjudications.length, 2);
    assert.ok(run.adjudications.every(a => a.provider === "claude"));
    assert.notEqual(run.adjudications[0].anchor, run.adjudications[1].anchor);
    const calls = readFileSync(log, "utf8").trim().split("\n").map(JSON.parse).filter(c => c.role === "adjudicate");
    assert.equal(calls.length, 2); assert.ok(calls.every(c => !c.hasReports));
  } else assert.match(run.outcome.reason, /other than the triage host/);
});

test("the provider bridge uses the adjudication schema without demanding a review report", async () => {
  const assignment = { id: "judge", role: "adjudicate", provider: "claude", fingerprint: "source", repository: "/repo",
    scope: { scope: "working-tree", excludePaths: [] }, contract: {}, findings: [{ id: "f" }] };
  assignment.resultSchema = resultSchema(assignment);
  const reply = { assignmentId: "judge", fingerprint: "source", verdicts: [{ findingId: "f", verdict: "upheld", evidence: "Reproduction" }] };
  assert.deepEqual(await reviewAssignment(assignment, { runner: async (options, dependencies) => {
    assert.match(dependencies.promptSuffix, /Adjudicate the supplied dispute only/);
    return dependencies.parseReport(JSON.stringify(reply));
  } }), reply);
});

test("adjudication inherits only its selected provider's credentials and profile", () => {
  const inherited = { ANTHROPIC_API_KEY: "synthetic-claude", CLAUDE_CONFIG_DIR: "/selected-claude", CODEX_API_KEY: "synthetic-codex", CODEX_HOME: "/selected-codex" };
  const judge = commandEnvironment({ role: "adjudicate", assignment: { provider: "claude" } }, inherited);
  assert.equal(judge.ANTHROPIC_API_KEY, inherited.ANTHROPIC_API_KEY);
  assert.equal(judge.CLAUDE_CONFIG_DIR, inherited.CLAUDE_CONFIG_DIR);
  assert.equal(judge.CODEX_API_KEY, undefined); assert.equal(judge.CODEX_HOME, undefined);
  const triage = commandEnvironment({ role: "triage" }, inherited);
  assert.equal(triage.ANTHROPIC_API_KEY, undefined);
});

test("clean post-repair review emits no false stall signal and submit rejects local recovery on all-fixed decisions without burning an attempt", async t => {
  let run = await fixture(t);
  // Discovery review reports 5 findings plus 1 unproved acceptance requirement (6 total).
  run = await runUntilBoundary(run.directory);
  assert.equal(run.pending.role, "review");
  await submit(run.directory, run.pending.id, {
    assignmentId: run.pending.id, fingerprint: run.pending.assignment.fingerprint, complete: true,
    findings: [1, 2, 3, 4, 5].map(n => ({ key: `finding-${n}`, path: "value.txt", severity: "high", title: `Defect ${n}`, evidence: `Observed defect ${n}` })),
    acceptance: [{ criterionId: "stages", status: "unsatisfied", evidence: "Stages incomplete", validationIds: ["unit"] }],
  });
  run = await runUntilBoundary(run.directory);
  assert.equal(run.pending.role, "review");
  await submit(run.directory, run.pending.id, {
    assignmentId: run.pending.id, fingerprint: run.pending.assignment.fingerprint, complete: true,
    findings: [], acceptance: [{ criterionId: "stages", status: "satisfied", evidence: "Checked baseline", validationIds: ["unit"] }],
  });
  // Initial triage marks all 6 findings actionable.
  run = await runUntilBoundary(run.directory);
  assert.equal(run.pending.role, "triage");
  assert.equal(run.pending.assignment.findings.length, 6);
  await submit(run.directory, run.pending.id, {
    assignmentId: run.pending.id, fingerprint: run.pending.assignment.fingerprint,
    decisions: run.pending.assignment.findings.map(f => ({ id: f.id, status: "actionable", evidence: "Verified against initial source" })),
  });
  // Round 1 repair fixes all 6 findings; validation passes; post-repair review comes back completely clean.
  run = await runUntilBoundary(run.directory);
  assert.equal(run.pending.role, "repair");
  await submit(run.directory, run.pending.id, {
    assignmentId: run.pending.id, fingerprint: run.pending.assignment.fingerprint,
    edits: [{ path: "value.txt", content: "4", reason: "Complete all stages", findingIds: run.pending.assignment.findings.map(f => f.id) }],
  });
  run = await runUntilBoundary(run.directory);
  assert.equal(run.pending.role, "review");
  await submit(run.directory, run.pending.id, {
    assignmentId: run.pending.id, fingerprint: run.pending.assignment.fingerprint, complete: true,
    findings: [], acceptance: [{ criterionId: "stages", status: "satisfied", evidence: "All stages complete and validated", validationIds: ["unit"] }],
  });
  // Post-repair triage must NOT receive a false-positive blocking-findings-not-falling signal.
  run = await runUntilBoundary(run.directory);
  assert.equal(run.pending.role, "triage");
  const triageId = run.pending.id;
  assert.deepEqual(run.pending.assignment.recoveryContext.signals, []);
  assert.deepEqual(run.recoverySignals ?? [], []);
  // Even if the caller mistakenly includes local recovery alongside all-fixed decisions, submit rejects before freezing.
  const fixedDecisions = run.pending.assignment.findings.map(f => ({ id: f.id, status: "fixed", evidence: "Verified against repaired source and validation" }));
  await assert.rejects(submit(run.directory, triageId, {
    assignmentId: triageId, fingerprint: run.pending.assignment.fingerprint, decisions: fixedDecisions,
    recovery: { diagnosis: "productive", strategy: "complete-stages-together", findingIds: fixedDecisions.map(d => d.id),
      evidence: "All previous findings closed", nextAction: "Obtain final terminal review" },
  }), /local recovery must address actionable in-threshold findings.*omit recovery/i);
  assert.equal(existsSync(resultFile(run, triageId)), false);
  // Naming no finding at all is the same mistake and gets the same correction, not a generic schema error.
  await assert.rejects(submit(run.directory, triageId, {
    assignmentId: triageId, fingerprint: run.pending.assignment.fingerprint, decisions: fixedDecisions,
    recovery: { diagnosis: "productive", strategy: "complete-stages-together", findingIds: [],
      evidence: "All previous findings closed", nextAction: "Obtain final terminal review" },
  }), /omit recovery when dispositions resolve all findings/);
  assert.equal(existsSync(resultFile(run, triageId)), false);
  // Stripping .recovery resubmits the exact same assignment ID without consuming another triage attempt.
  await submit(run.directory, triageId, {
    assignmentId: triageId, fingerprint: run.pending.assignment.fingerprint, decisions: fixedDecisions,
  });
  // Balanced review transitions to the second independent terminal review and converges cleanly.
  run = await runUntilBoundary(run.directory);
  assert.equal(run.pending.role, "review");
  assert.equal(run.reports.length, 1);
  assert.equal(run.assignmentAttempts.filter(a => a.role === "triage" && a.round === 1).length, 1);
  await submit(run.directory, run.pending.id, {
    assignmentId: run.pending.id, fingerprint: run.pending.assignment.fingerprint, complete: true,
    findings: [], acceptance: [{ criterionId: "stages", status: "satisfied", evidence: "Second independent terminal review", validationIds: ["unit"] }],
  });
  run = await runUntilBoundary(run.directory);
  assert.equal(run.pending.role, "triage");
  await submit(run.directory, run.pending.id, {
    assignmentId: run.pending.id, fingerprint: run.pending.assignment.fingerprint, decisions: fixedDecisions,
  });
  run = await runUntilBoundary(run.directory);
  assert.equal(run.phase, "CONVERGED", JSON.stringify(run.outcome));
  assert.deepEqual(run.recoverySignals ?? [], []);
  assert.deepEqual(run.recoveries ?? [], []);
});

async function submitAndAdvance(run, role, result) {
  const assignment = run.pending.assignment;
  assert.equal(assignment.role, role);
  await submit(run.directory, assignment.id, { assignmentId: assignment.id, fingerprint: assignment.fingerprint, ...result });
  return runUntilBoundary(run.directory);
}
async function triageAfterPartialRepair(t, initialKeys, reviewedKeys, acceptanceStatus = "satisfied", args = []) {
  const report = keys => ({
    complete: true,
    findings: keys.map(key => ({ key, path: "value.txt", severity: "medium", title: key, evidence: `Stage ${key} is incomplete` })),
    acceptance: [{ criterionId: "stages", status: acceptanceStatus, evidence: "Inspected stage completion", validationIds: ["unit"] }],
  });
  let run = await fixture(t, args);
  run = await runUntilBoundary(run.directory);
  for (let i = 0; i < 2; i++) run = await submitAndAdvance(run, "review", report(initialKeys));
  const ids = run.pending.assignment.findings.map(f => f.id);
  run = await submitAndAdvance(run, "triage", { decisions: ids.map(id => ({ id, status: "actionable", evidence: "Needs stage 4" })) });
  run = await submitAndAdvance(run, "repair", { edits: [{ path: "value.txt", content: "1", reason: "Partial mitigation", findingIds: ids }] });
  return submitAndAdvance(run, "review", report(reviewedKeys));
}

test("post-repair triage keeping findings actionable after a clean review reopens with a stall signal and surfaces stateful retry errors", async t => {
  let run = await triageAfterPartialRepair(t, ["stage-4"], []);
  assert.equal(run.pending.role, "triage");
  assert.deepEqual(run.pending.assignment.recoveryContext.signals, []);
  // Triage keeps the finding actionable without recovery; controller records the stall signal and reopens triage without an error penalty.
  const actionableDecisions = run.pending.assignment.findings.map(f => ({ id: f.id, status: "actionable", evidence: "Value is still 1, not 4" }));
  await submit(run.directory, run.pending.id, {
    assignmentId: run.pending.id, fingerprint: run.pending.assignment.fingerprint, decisions: actionableDecisions,
  });
  run = await runUntilBoundary(run.directory);
  assert.equal(run.pending.role, "triage");
  assert.equal(run.pending.assignment.recoveryContext.signals.length, 1);
  assert.equal(run.pending.assignment.recoveryContext.signals[0].kind, "blocking-findings-not-falling");
  assert.equal(run.assignmentAttempts.some(a => a.error), false);
  assert.equal(status(run).assignments[0].previousError, undefined);
  // Omitting recovery now fails stateful triage validation. Both retry interfaces carry the reason.
  const failedTriageId = run.pending.id;
  await submit(run.directory, failedTriageId, {
    assignmentId: failedTriageId, fingerprint: run.pending.assignment.fingerprint, decisions: actionableDecisions,
  });
  run = await runUntilBoundary(run.directory);
  assert.equal(run.pending.role, "triage");
  const snap = status(run);
  assert.equal(snap.assignments[0].attempt, 2);
  assert.equal(snap.assignments[0].previousAssignmentId, failedTriageId);
  assert.match(snap.assignments[0].previousError, /Stalled repair requires an evidence-backed recovery diagnosis/);
  assert.equal(run.pending.assignment.previousAttempt.assignmentId, failedTriageId);
  assert.match(run.pending.assignment.previousAttempt.error, /Stalled repair requires an evidence-backed recovery diagnosis/);
  // Supplying the recovery diagnosis advances to Round 2 repair and converges.
  await submit(run.directory, run.pending.id, {
    assignmentId: run.pending.id, fingerprint: run.pending.assignment.fingerprint, decisions: actionableDecisions,
    recovery: { diagnosis: "local-repair", strategy: "complete-final-stage", findingIds: actionableDecisions.map(d => d.id),
      evidence: "First repair stopped at 1 instead of 4", nextAction: "Write stage 4 directly" },
  });
  run = await runUntilBoundary(run.directory);
  assert.equal(run.pending.role, "repair");
  assert.equal(run.round, 2);
  await submit(run.directory, run.pending.id, {
    assignmentId: run.pending.id, fingerprint: run.pending.assignment.fingerprint,
    edits: [{ path: "value.txt", content: "4", reason: "Complete stage 4", findingIds: run.pending.assignment.findings.map(f => f.id) }],
  });
  run = await drive(run);
  assert.equal(run.phase, "CONVERGED", JSON.stringify(run.outcome));
  assert.equal(run.round, 2);
});

test("answering a reopened triage question consumes the stall signal and allows the next repair", async t => {
  let run = await triageAfterPartialRepair(t, ["stage-4"], []);
  const decisions = run.pending.assignment.findings.map(f => ({ id: f.id, status: "actionable", evidence: "Stage 4 is still missing" }));
  run = await submitAndAdvance(run, "triage", { decisions });
  const [signal] = run.pending.assignment.recoveryContext.signals;
  assert.equal(signal.kind, "blocking-findings-not-falling");
  run = await submitAndAdvance(run, "triage", {
    question: { text: "Should stage 4 require the legacy input?", evidence: "The contract leaves legacy inputs unspecified", recommended: "Include them" },
  });
  assert.equal(run.waitingForAnswer, true);
  assert.deepEqual(run.recovery.signalIds, [signal.id]);
  await answer(run.directory, "Include legacy inputs");
  run = await runUntilBoundary(run.directory);
  assert.deepEqual(run.pending.assignment.recoveryContext.signals, []);
  run = await submitAndAdvance(run, "triage", { decisions });
  assert.equal(run.pending.role, "repair");
  assert.equal(run.round, 2);
});

const countSignals = context => context.signals.filter(s => s.kind === "blocking-findings-not-falling");
// A fresh report names A and C; triage rejects C and keeps the unreported B
// actionable, so its dispositions raise a signal the assignment never showed.
function partialOverlap(run) {
  const { findings, recoveryContext } = run.pending.assignment;
  const ids = Object.fromEntries(findings.map(f => [f.key, f.id]));
  const decisions = findings.map(f => ({ id: f.id, status: f.key === "C" ? "rejected" : "actionable", evidence: `Checked stage ${f.key}` }));
  const recovery = findingIds => ({ diagnosis: "local-repair", strategy: "complete-missing-stages", findingIds,
    evidence: `The partial repair left ${findingIds.length} named stages incomplete`, nextAction: "Complete the missing stages" });
  // The assignment's count signal names the reported findings only; nothing it shows names B.
  assert.deepEqual(countSignals(recoveryContext).map(s => s.findingIds), [[ids.A, ids.C].sort()]);
  assert.equal(recoveryContext.signals.some(s => s.findingIds.includes(ids.B)), false);
  return { ids, decisions, recovery };
}
const coversBoth = (run, ids) => countSignals(run.pending.assignment.recoveryContext).some(s => s.findingIds.includes(ids.A) && s.findingIds.includes(ids.B));

test("a diagnosis that misses a stall signal its assignment never showed reopens triage without a failed attempt, even at an attempt cap of one", async t => {
  let run = await triageAfterPartialRepair(t, ["A", "B"], ["A", "C"], "satisfied", ["--max-provider-attempts", "1"]);
  const { ids, decisions, recovery } = partialOverlap(run);
  run = await submitAndAdvance(run, "triage", { decisions, recovery: recovery([ids.A]) });
  assert.equal(run.pending?.role, "triage", JSON.stringify(run.outcome));
  assert.equal(run.pending.assignment.previousAttempt, undefined);
  assert.equal(run.assignmentAttempts.some(a => a.error), false);
  assert.equal(status(run).assignments[0].previousError, undefined);
  assert.ok(coversBoth(run, ids), "The reopened assignment shows the signal for both findings kept actionable");
  // The worker has now seen the signal; a diagnosis that covers it starts the next repair.
  run = await submitAndAdvance(run, "triage", { decisions, recovery: recovery([ids.A, ids.B]) });
  assert.equal(run.pending.role, "repair");
  assert.deepEqual(run.pending.assignment.findings.map(f => f.id).sort(), [ids.A, ids.B].sort());
});

test("a second diagnosis that still misses the signal on the reopened triage is rejected as a failed attempt", async t => {
  let run = await triageAfterPartialRepair(t, ["A", "B"], ["A", "C"]);
  const { ids, decisions, recovery } = partialOverlap(run);
  run = await submitAndAdvance(run, "triage", { decisions, recovery: recovery([ids.A]) });
  assert.equal(run.pending.assignment.previousAttempt, undefined);
  const reopenedId = run.pending.id;
  assert.ok(coversBoth(run, ids));
  run = await submitAndAdvance(run, "triage", { decisions, recovery: recovery([ids.A]) });
  assert.equal(run.pending.role, "triage");
  assert.equal(run.pending.assignment.previousAttempt.assignmentId, reopenedId);
  assert.match(run.pending.assignment.previousAttempt.error, /every still-actionable stall signal/);
  assert.match(status(run).assignments[0].previousError, /every still-actionable stall signal/);
  assert.equal(run.assignmentAttempts.filter(a => a.error).length, 1);
  run = await submitAndAdvance(run, "triage", { decisions, recovery: recovery([ids.A, ids.B]) });
  assert.equal(run.pending.role, "repair");
});

test("a diagnosis naming every finding kept actionable is accepted although its assignment showed a narrower signal", async t => {
  let run = await triageAfterPartialRepair(t, ["A", "B"], ["A", "C"]);
  const { ids, decisions, recovery } = partialOverlap(run);
  run = await submitAndAdvance(run, "triage", { decisions, recovery: recovery([ids.A, ids.B]) });
  assert.equal(run.pending.role, "repair");
  assert.equal(run.round, 2);
  assert.equal(run.assignmentAttempts.some(a => a.error), false);
  assert.equal(run.assignmentAttempts.filter(a => a.role === "triage" && a.round === 1).length, 1);
});

test("a finding first raised by the second terminal review is compared with the count before the repair", async t => {
  // One actionable finding authorizes the repair. The first fresh review is clean and triage marks it fixed.
  let run = await triageAfterPartialRepair(t, ["stage-4"], []);
  assert.deepEqual(run.pending.assignment.recoveryContext.signals, []);
  const [stage] = run.pending.assignment.findings;
  run = await submitAndAdvance(run, "triage", { decisions: [{ id: stage.id, status: "fixed", evidence: "Stage 4 no longer reported; unit check passes" }] });
  assert.equal(run.pending.role, "review");
  assert.equal(run.round, 1);
  // The second terminal reviewer leaves the criterion uncertain: one open finding again, as before the repair.
  run = await submitAndAdvance(run, "review", { complete: true, findings: [],
    acceptance: [{ criterionId: "stages", status: "uncertain", evidence: "No test exercises stage completion", validationIds: ["unit"] }] });
  assert.equal(run.pending.role, "triage");
  assert.equal(run.round, 1);
  assert.deepEqual(run.pending.assignment.recoveryContext.signals.map(s => [s.kind, s.findingIds]),
    [["blocking-findings-not-falling", ["requirement-stages"]]]);
  assert.match(run.pending.assignment.recoveryContext.signals[0].evidence, /previously 1\b/);
  // Another repair of that requirement needs a diagnosis.
  const decisions = [{ id: stage.id, status: "fixed", evidence: "Stage 4 no longer reported; unit check passes" },
    { id: "requirement-stages", status: "actionable", evidence: "Stage completion has no covering test" }];
  run = await submitAndAdvance(run, "triage", { decisions });
  assert.equal(run.pending.role, "triage");
  assert.match(run.pending.assignment.previousAttempt.error, /Stalled repair requires an evidence-backed recovery diagnosis/);
  run = await submitAndAdvance(run, "triage", { decisions, recovery: { diagnosis: "local-repair", strategy: "cover-stage-completion",
    findingIds: ["requirement-stages"], evidence: "The first repair changed the stage without a covering check", nextAction: "Add the covering check" } });
  assert.equal(run.pending.role, "repair");
  assert.equal(run.round, 2);
});

test("at the round limit a partial diagnosis is accepted like an omitted one, and an invalid diagnosis is still rejected", async t => {
  const report = { complete: true,
    findings: ["A", "B"].map(key => ({ key, path: "value.txt", severity: "medium", title: key, evidence: `Stage ${key} is incomplete` })),
    acceptance: [{ criterionId: "stages", status: "satisfied", evidence: "Inspected stage completion", validationIds: ["unit"] }] };
  let run = await fixture(t, ["--max-rounds", "2"]);
  run = await runUntilBoundary(run.directory);
  for (let i = 0; i < 2; i++) run = await submitAndAdvance(run, "review", report);
  const ids = Object.fromEntries(run.pending.assignment.findings.map(f => [f.key, f.id]));
  const decisions = Object.values(ids).map(id => ({ id, status: "actionable", evidence: "Both stages are incomplete" }));
  const recovery = (strategy, findingIds, evidence) => ({ diagnosis: "local-repair", strategy, findingIds, evidence, nextAction: "Complete the named stages" });
  const repair = content => ({ edits: [{ path: "value.txt", content, reason: "Partial mitigation", findingIds: Object.values(ids) }] });
  run = await submitAndAdvance(run, "triage", { decisions });
  run = await submitAndAdvance(run, "repair", repair("1"));
  run = await submitAndAdvance(run, "review", report);
  // Round 1 did not lower the count; the diagnosis covers both findings and authorizes the last round.
  assert.deepEqual(countSignals(run.pending.assignment.recoveryContext).map(s => [s.round, s.findingIds]), [[1, [ids.A, ids.B].sort()]]);
  run = await submitAndAdvance(run, "triage", { decisions, recovery: recovery("complete-both-stages", [ids.A, ids.B], "Round 1 stopped at stage 1") });
  run = await submitAndAdvance(run, "repair", repair("2"));
  assert.equal(run.round, 2);
  run = await submitAndAdvance(run, "review", report);
  // At the limit the count is flat again. A diagnosis is still checked for validity...
  assert.deepEqual(countSignals(run.pending.assignment.recoveryContext).map(s => [s.round, s.findingIds]), [[2, [ids.A, ids.B].sort()]]);
  run = await submitAndAdvance(run, "triage", { decisions, recovery: recovery("complete-both-stages", [ids.A], "Round 2 stopped at stage 2") });
  assert.equal(run.pending.role, "triage");
  assert.match(run.pending.assignment.previousAttempt.error, /strategy already failed/);
  // ...but leaving a finding of the signal uncovered no longer costs an attempt: no repair can follow either way.
  run = await submitAndAdvance(run, "triage", { decisions, recovery: recovery("complete-stage-a-first", [ids.A], "Round 2 stopped at stage 2") });
  assert.equal(run.phase, "ROUND_LIMIT", JSON.stringify(run.outcome));
  assert.equal(run.round, 2);
  assert.equal(run.assignmentAttempts.filter(a => a.error).length, 1);
  assert.equal(status(run).recovery.diagnosis, "budget");
});

test("a reserved repair round at the limit still owes the stall diagnosis, omitted or partial", async t => {
  const report = { complete: true,
    findings: ["A", "B", "C"].map(key => ({ key, path: "value.txt", severity: "medium", title: key, evidence: `Stage ${key} is incomplete` })),
    acceptance: [{ criterionId: "stages", status: "satisfied", evidence: "Inspected stage completion", validationIds: ["unit"] }] };
  let run = await fixture(t, ["--max-rounds", "2"]);
  run = await runUntilBoundary(run.directory);
  for (let i = 0; i < 2; i++) run = await submitAndAdvance(run, "review", report);
  const ids = Object.fromEntries(run.pending.assignment.findings.map(f => [f.key, f.id]));
  const decisions = stageC => [{ id: ids.A, status: "actionable", evidence: "Stage A is incomplete" },
    { id: ids.B, status: "actionable", evidence: "Stage B is incomplete" }, { id: ids.C, status: stageC, evidence: "Checked stage C" }];
  const recovery = (strategy, findingIds) => ({ diagnosis: "local-repair", strategy, findingIds,
    evidence: `Diagnosed ${findingIds.length} of the stages kept actionable`, nextAction: "Complete the named stages" });
  run = await submitAndAdvance(run, "triage", { decisions: decisions("actionable") });
  run = await submitAndAdvance(run, "repair", { edits: [{ path: "value.txt", content: "1", reason: "Partial mitigation", findingIds: Object.values(ids) }] });
  run = await submitAndAdvance(run, "review", report);
  const [signal] = countSignals(run.pending.assignment.recoveryContext);
  assert.deepEqual(signal.findingIds, Object.values(ids).sort());
  // Triage rejects C, so the count falls and no diagnosis is owed. The one it gives names A only, which leaves the signal pending for B.
  await submit(run.directory, run.pending.id, { assignmentId: run.pending.id, fingerprint: run.pending.assignment.fingerprint,
    decisions: decisions("rejected"), recovery: recovery("complete-stage-a", [ids.A]) });
  // Enter the last round, then change the source before its repair assignment is issued: the round stays reserved.
  for (let n = 0; n < 20 && !(run.phase === "REPAIR" && !run.pending); n++) run = await advance(run.directory);
  assert.deepEqual([run.phase, run.round, run.pending], ["REPAIR", 2, null]);
  writeFileSync(path.join(run.root, "value.txt"), "1\n");
  run = await runUntilBoundary(run.directory);
  assert.equal(run.pending.role, "triage");
  assert.equal(run.round, 2);
  assert.equal(run.assignmentAttempts.some(a => a.role === "repair" && a.round === 2), false);
  assert.ok(run.pending.assignment.recoveryContext.signals.some(s => s.id === signal.id), "The reassessment shows the pending count signal");
  // A repair can still follow in the reserved round, so the limit does not waive the diagnosis. Omitting it is rejected...
  run = await submitAndAdvance(run, "triage", { decisions: decisions("rejected") });
  assert.equal(run.pending.role, "triage", JSON.stringify(run.outcome));
  assert.match(run.pending.assignment.previousAttempt.error, /Stalled repair requires an evidence-backed recovery diagnosis/);
  // ...a partial one is rejected as well...
  run = await submitAndAdvance(run, "triage", { decisions: decisions("rejected"), recovery: recovery("complete-stage-a-then-b", [ids.A]) });
  assert.equal(run.pending.role, "triage", JSON.stringify(run.outcome));
  assert.match(run.pending.assignment.previousAttempt.error, /every still-actionable stall signal/);
  // ...and a covering one starts the reserved repair.
  run = await submitAndAdvance(run, "triage", { decisions: decisions("rejected"), recovery: recovery("complete-stages-a-and-b", [ids.A, ids.B]) });
  assert.equal(run.pending.role, "repair");
  assert.equal(run.round, 2);
  assert.deepEqual(run.pending.assignment.findings.map(f => f.id).sort(), [ids.A, ids.B].sort());
});

// A claim rejected before the repair, which the post-repair pass does not
// re-report, goes to an independent judge. Returns the triage reissued after
// the verdict, still in the round of that repair.
async function adjudicatedAfterPartialRepair(t, verdict) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "jig-judged-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const report = value => ({ complete: true, findings: [
    { key: "stage-4", path: "value.txt", severity: "medium", title: "Stage incomplete", evidence: "All four stages are required" },
    ...(value === 0 ? [{ key: "noise", path: "value.txt", severity: "low", title: "Disputed claim", evidence: "Claim about a consumer contract" }] : [])],
  acceptance: [{ criterionId: "stages", status: "satisfied", evidence: "Inspected stage and receipt", validationIds: ["unit"] }] });
  const adapter = path.join(directory, "judge.mjs");
  writeFileSync(adapter, `import { readFileSync } from 'node:fs';
const chunks = []; for await (const c of process.stdin) chunks.push(c);
const a = JSON.parse(Buffer.concat(chunks));
const report = ${report.toString()};
const result = a.role === 'adjudicate'
  ? {verdicts:a.findings.map(f=>({findingId:f.id,verdict:${JSON.stringify(verdict)},evidence:'Independent consumer probe establishes the claim verdict'}))}
  : report(Number(readFileSync(a.repository+'/value.txt','utf8')));
process.stdout.write(JSON.stringify({assignmentId:a.id,fingerprint:a.fingerprint,...result}));`);
  let run = await fixture(t, ["--reviewers", "codex,claude"], { reviewers: [{ id: "codex" }, { id: "claude", command: [process.execPath, adapter] }] });
  run = await runUntilBoundary(run.directory);
  run = await submitAndAdvance(run, "review", report(0));
  const ids = Object.fromEntries(run.pending.assignment.findings.map(f => [f.key, f.id]));
  const decisions = [{ id: ids["stage-4"], status: "actionable", evidence: "Stage 4 is missing" },
    { id: ids.noise, status: "rejected", evidence: "Consumer evidence disproves the reported claim" }];
  run = await submitAndAdvance(run, "triage", { decisions });
  run = await submitAndAdvance(run, "repair", { edits: [{ path: "value.txt", content: "1", reason: "Partial mitigation", findingIds: [ids["stage-4"]] }] });
  // The fresh pass reports stage-4 only: one open finding, as before the repair. Nobody re-reports the rejected claim.
  run = await submitAndAdvance(run, "review", report(1));
  assert.deepEqual(countSignals(run.pending.assignment.recoveryContext).map(s => s.findingIds), [[ids["stage-4"]]]);
  run = await submitAndAdvance(run, "triage", { decisions, recovery: { diagnosis: "disputed-finding", findingIds: [ids.noise],
    evidence: "A maintainer disputes the rejection; compare both readings", nextAction: "Adjudicate the consumer contract" } });
  assert.equal(run.pending.role, "triage");
  assert.equal(run.round, 1);
  assert.deepEqual(run.pending.assignment.adjudications.map(a => [a.findingId, a.verdict]), [[ids.noise, verdict]]);
  assert.equal(run.ledger[ids.noise].history.some(h => h.pass === run.pass && h.event === "reported"), false);
  return { run, ids };
}
const countsBoth = (run, ids) => countSignals(run.pending.assignment.recoveryContext).some(s => s.findingIds.includes(ids.noise)
  && s.findingIds.includes(ids["stage-4"]) && /2 potentially blocking findings remain; previously 1\b/.test(s.evidence));

test("a finding reopened with new adjudication evidence counts toward the stall before triage is reissued", async t => {
  let { run, ids } = await adjudicatedAfterPartialRepair(t, "rejected");
  // The judge confirmed the rejection, so the claim stays out of the count until triage reopens it with new evidence in the same pass.
  assert.deepEqual(countSignals(run.pending.assignment.recoveryContext).map(s => s.findingIds), [[ids["stage-4"]]]);
  run = await submitAndAdvance(run, "triage", { reopen: { findingId: ids.noise, evidence: "A newly located production caller depends on the disputed behavior" } });
  assert.equal(run.pending.role, "triage");
  assert.equal(run.round, 1);
  assert.ok(countsBoth(run, ids), "The reopened finding is part of the count shown to the reissued triage");
  const reopened = run.ledger[ids.noise].history.find(h => h.event === "adjudication-reopened");
  assert.deepEqual([reopened.pass, reopened.round], [run.pass, run.round]);
});

for (const verdict of ["upheld", "needs-input"]) test(`a finding with an applicable ${verdict} adjudication counts toward the stall although the fresh review did not report it`, async t => {
  let { run, ids } = await adjudicatedAfterPartialRepair(t, verdict);
  assert.equal(run.ledger[ids.noise].status, verdict === "upheld" ? "actionable" : "blocked");
  assert.ok(countsBoth(run, ids), `The ${verdict} finding is part of the count shown to the next triage of the same repair`);
  if (verdict !== "upheld") return;
  // Another repair of both findings then needs a diagnosis that names the upheld one too.
  const decisions = [ids["stage-4"], ids.noise].map(id => ({ id, status: "actionable", evidence: "Still open on the repaired source" }));
  const recovery = findingIds => ({ diagnosis: "local-repair", strategy: "complete-stage-and-consumer-contract", findingIds,
    evidence: "The partial repair left the stage and the upheld consumer claim open", nextAction: "Repair both" });
  run = await submitAndAdvance(run, "triage", { decisions, recovery: recovery([ids["stage-4"]]) });
  assert.match(run.pending.assignment.previousAttempt.error, /every still-actionable stall signal/);
  run = await submitAndAdvance(run, "triage", { decisions, recovery: recovery([ids["stage-4"], ids.noise]) });
  assert.equal(run.pending.role, "repair");
  assert.equal(run.round, 2);
});

test("a repeated uncertain acceptance criterion signals a stall on the first post-repair triage assignment", async t => {
  const run = await triageAfterPartialRepair(t, [], [], "uncertain");
  assert.equal(run.pending.role, "triage");
  const signals = run.pending.assignment.recoveryContext.signals;
  assert.deepEqual(signals.map(s => [s.kind, s.findingIds]), [["blocking-findings-not-falling", ["requirement-stages"]]]);
});

for (const [label, hostArgs, reviewers, expectedJudge] of [
  ["codex host with antigravity reviewer", ["--host", "codex", "--reviewers", "codex,antigravity"], ["codex", "antigravity"], "antigravity"],
  ["antigravity host with claude reviewer", ["--host", "antigravity", "--reviewers", "claude,antigravity"], ["claude", "antigravity"], "claude"],
  ["antigravity host with only antigravity reviewer", ["--host", "antigravity"], ["antigravity"], null],
]) test(`disputed finding adjudication routing: ${label}`, async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "jig-agy-judge-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const adapter = path.join(dir, "judge.mjs");
  writeFileSync(adapter, `import { readFileSync } from "node:fs";
let input = ""; for await (const chunk of process.stdin) input += chunk;
const a = JSON.parse(input);
const value = Number(readFileSync(a.repository + "/value.txt", "utf8"));
const body = a.role === "adjudicate"
  ? { verdicts: a.findings.map(f => ({ findingId: f.id, verdict: "rejected", evidence: "Independent check disproves claim" })) }
  : { complete: true,
      findings: [
        ...(value < 4 ? [{ key: "stage-4", path: "value.txt", severity: "high", title: "Stage 4 pending", evidence: "Value is " + value }] : []),
        { key: "noise", path: "value.txt", severity: "medium", title: "Disputed contract claim", evidence: "Disputed claim" },
      ],
      acceptance: [{ criterionId: "stages", status: value >= 4 ? "satisfied" : "unsatisfied", evidence: "Value is " + value, validationIds: ["unit"] }] };
process.stdout.write(JSON.stringify({ assignmentId: a.id, fingerprint: a.fingerprint, ...body }));`);
  let run = await fixture(t, hostArgs, {
    reviewers: reviewers.map(id => (id === "codex" && hostArgs.includes("codex") ? { id } : { id, command: [process.execPath, adapter] })),
  });
  for (let n = 0; n < 25; n++) {
    run = await runUntilBoundary(run.directory);
    if (TERMINAL.has(run.phase)) break;
    const a = run.pending.assignment;
    const value = Number(readFileSync(path.join(a.repository, "value.txt"), "utf8"));
    let result;
    if (a.role === "review") {
      result = {
        complete: true,
        findings: [
          ...(value < 4 ? [{ key: "stage-4", path: "value.txt", severity: "high", title: "Stage 4 pending", evidence: `Value is ${value}` }] : []),
          { key: "noise", path: "value.txt", severity: "medium", title: "Disputed contract claim", evidence: "Disputed claim" },
        ],
        acceptance: [{ criterionId: "stages", status: value >= 4 ? "satisfied" : "unsatisfied", evidence: `Value is ${value}`, validationIds: ["unit"] }],
      };
    } else if (a.role === "repair") {
      result = { edits: [{ path: "value.txt", content: "4", reason: "Complete required stages", findingIds: a.findings.map(f => f.id) }] };
    } else {
      result = {
        decisions: a.findings.map(f => ({
          id: f.id,
          status: f.key === "noise" ? "rejected" : value === 4 ? "fixed" : "actionable",
          evidence: f.key === "noise" ? "Consumer evidence disproves claim" : "Source and checks verify stage",
        })),
      };
      if (a.recoveryContext.signals.some(s => s.kind === "rejection-disputed") && !a.adjudications.length) {
        result.recovery = {
          diagnosis: "disputed-finding",
          findingIds: a.findings.filter(f => f.key === "noise").map(f => f.id),
          evidence: "Independent review re-raised the rejected claim",
          nextAction: "Adjudicate with another selected provider",
        };
      }
    }
    await submit(run.directory, a.id, { assignmentId: a.id, fingerprint: a.fingerprint, ...result });
  }
  if (expectedJudge) {
    assert.equal(run.phase, "CONVERGED", JSON.stringify(run.outcome));
    assert.equal(run.adjudications.length, 1);
    assert.equal(run.adjudications[0].provider, expectedJudge);
  } else {
    assert.equal(run.phase, "RECOVERY_REQUIRED", JSON.stringify(run.outcome));
    assert.match(run.outcome.reason, /other than the triage host/);
  }
});
