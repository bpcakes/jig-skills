import "./fixtures/no-session-marker.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  ACTIONABLE_VALUE_PROFILES,
  DEFERRED_VALUE_PROFILES,
  FINDING_ORIGINS,
  RISK_PROFILES,
  ROOT_CAUSE_SCOPES,
  VALUE_PROFILES,
  pickClassification,
  validateClassification,
} from "../skills/panel-review/scripts/review-classification.mjs";
import { causalGuidance, readBrief } from "../skills/panel-review/scripts/review-brief.mjs";
import { buildReviewPrompt } from "../skills/panel-review/scripts/review-context.mjs";
import { createHandoff, readHandoff } from "../skills/panel-review/scripts/review-handoff.mjs";
import { captureFingerprint } from "../skills/panel-review/scripts/scope-fingerprint.mjs";
import { logFindings } from "../skills/panel-review/scripts/beads-findings.mjs";
import { assertResult } from "../skills/review-fix-loop/scripts/assignment-schema.mjs";
import { runUntilBoundary, status, submit } from "../skills/review-fix-loop/scripts/review-fix-loop.mjs";
import { createWorkingTreeRun as createRun } from "./fixtures/working-tree-loop.mjs";

const exporter = fileURLToPath(new URL("../skills/panel-review/scripts/review-handoff.mjs", import.meta.url));

function repoFixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "jig-class-repo-"));
  const artifacts = mkdtempSync(path.join(tmpdir(), "jig-class-data-"));
  const runs = [];
  t.after(() => {
    for (const run of runs) rmSync(path.dirname(run.workspaceRoot), { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
    rmSync(artifacts, { recursive: true, force: true });
  });
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  writeFileSync(path.join(root, "value.cjs"), "module.exports = 0;\n");
  writeFileSync(path.join(root, "first.cjs"), "module.exports = items => items[0] || 'empty';\n");
  git("add", ".");
  git("commit", "-qm", "initial");
  writeFileSync(path.join(root, "value.cjs"), "module.exports = 1;\n");
  const briefFile = path.join(artifacts, "brief.json");
  writeFileSync(briefFile, JSON.stringify({
    goal: "Export 2 from value.cjs",
    requirements: [{ id: "value", text: "Exports 2", source: "User" }],
    constraints: [],
    nonGoals: [],
    unknowns: [],
  }));
  const contract = {
    goal: "Export 2 from value.cjs",
    acceptanceCriteria: [{ id: "value", description: "Exports 2" }],
    nonGoals: [],
    compatibilityConstraints: [],
    permittedBehaviorChanges: ["Update value.cjs export"],
    requiredValidation: [{
      id: "unit",
      argv: [process.execPath, "-e", "require('node:assert/strict').equal(require('./value.cjs'), 2)"],
    }],
  };
  const reviewers = [
    { name: "Claude", status: "completed", coverage: "complete", limitations: [], report: "value.cjs exports 1 instead of 2." },
    { name: "Codex", status: "completed", coverage: "complete", limitations: [], report: "value.cjs exports 1; also theoretical pre-existing edge case." },
  ];
  return {
    root,
    artifacts,
    briefFile,
    contract,
    reviewers,
    async capture() {
      return captureFingerprint({ cwd: root, scope: "working-tree" });
    },
    async start(fromReview = null, options = {}) {
      const run = await createRun({ cwd: root, contract, fromReview, options });
      runs.push(run);
      return run;
    },
  };
}

async function respond(run, payload) {
  await submit(run.directory, run.pending.id, {
    assignmentId: run.pending.id,
    fingerprint: run.fingerprint.fingerprint,
    ...payload,
  });
  return runUntilBoundary(run.directory);
}

test("classification vocabulary validates origin, risk, value, and root-cause scope", () => {
  assert.deepEqual(FINDING_ORIGINS, ["newly-introduced", "pre-existing"]);
  assert.deepEqual(RISK_PROFILES, ["happy-path", "level-1-failure", "level-n-failure", "theoretical-edge-case"]);
  assert.deepEqual(ACTIONABLE_VALUE_PROFILES, ["must-fix", "worth-fixing"]);
  assert.deepEqual(DEFERRED_VALUE_PROFILES, ["questionable", "diminishing-returns", "negative-value"]);
  assert.deepEqual(VALUE_PROFILES, [...ACTIONABLE_VALUE_PROFILES, ...DEFERRED_VALUE_PROFILES]);
  assert.deepEqual(ROOT_CAUSE_SCOPES, ["local", "structural"]);

  assert.equal(validateClassification({
    origin: "newly-introduced",
    riskProfile: "happy-path",
    valueProfile: "must-fix",
    rootCauseScope: "structural",
  }, { actionableOnly: true }), null);

  for (const valueProfile of DEFERRED_VALUE_PROFILES) {
    assert.match(validateClassification({ valueProfile }, { actionableOnly: true }), /Only actionable findings/);
    assert.equal(validateClassification({
      origin: "pre-existing",
      riskProfile: "theoretical-edge-case",
      valueProfile,
      rootCauseScope: "local",
    }, { requireDeferred: true }), null);
  }
  assert.match(validateClassification({
    origin: "newly-introduced",
    riskProfile: "level-1-failure",
    valueProfile: "worth-fixing",
  }, { requireDeferred: true }), /non-blocking valueProfile/);
  assert.match(validateClassification({ origin: "unknown" }), /Invalid origin/);
  assert.match(validateClassification({ riskProfile: "level-2-failure" }), /Invalid riskProfile/);
  assert.match(validateClassification({ valueProfile: "nice-to-have" }), /Invalid valueProfile/);
  assert.match(validateClassification({ rootCauseScope: "global" }), /Invalid rootCauseScope/);

  assert.deepEqual(
    pickClassification({ origin: "pre-existing", riskProfile: "level-n-failure", valueProfile: undefined, extra: 1 }),
    { origin: "pre-existing", riskProfile: "level-n-failure" },
  );
});

test("discovery prompts request static defect analysis without fix suggestions and stay within prompt budget", () => {
  const prompt = buildReviewPrompt({ label: "working tree" }, { text: "+x", incomplete: false, limitations: [] });
  assert.match(causalGuidance, /do not suggest how to fix the code during discovery/i);
  assert.match(causalGuidance, /newly introduced.*pre-existing/i);
  assert.match(causalGuidance, /local omission\/mistake or a symptom of a deeper structural issue/i);
  assert.match(prompt, /static analysis; do not suggest how to fix the code yet/i);
  assert.match(prompt, /without executing project code, dependencies, tests, builds, or runtime probes/);
  assert.match(prompt, /Origin: newly-introduced \| pre-existing/);
  assert.match(prompt, /Failure condition:/);
  assert.doesNotMatch(prompt, /^\s*Recommendation:/m);
  assert.ok(Buffer.byteLength(prompt) < 8192, `prompt should stay compact, got ${Buffer.byteLength(prompt)} bytes`);
});

test("the documented handoff example passes real finding and reviewer validation", async t => {
  const f = repoFixture(t);
  const doc = readFileSync(new URL("../skills/panel-review/references/review-handoff.md", import.meta.url), "utf8");
  const review = JSON.parse(doc.split("```json")[1].split("```")[0]);
  const handoff = createHandoff({ capture: await f.capture(), brief: readBrief(f.briefFile), ...review });
  assert.equal(handoff.payload.deferredFindings.length, 1);
});

test("review handoff supports classified actionable findings, deferredFindings, and structuralNotes while gating non-blocking items", async (t) => {
  const f = repoFixture(t);
  const capture = await f.capture();
  const brief = readBrief(f.briefFile);
  const actionable = [{
    key: "wrong-export",
    path: "value.cjs",
    severity: "high",
    title: "Wrong export",
    evidence: "Exports 1 instead of 2 on the happy path.",
    sources: ["Claude", "Codex"],
    origin: "newly-introduced",
    riskProfile: "happy-path",
    valueProfile: "must-fix",
    rootCauseScope: "local",
  }];
  const deferredFindings = [{
    key: "theoretical-edge",
    path: "value.cjs",
    severity: "low",
    title: "Theoretical prototype mutation",
    evidence: "Requires hostile global prototype tampering; diminishing returns to guard locally.",
    sources: ["Codex"],
    origin: "pre-existing",
    riskProfile: "theoretical-edge-case",
    valueProfile: "diminishing-returns",
    rootCauseScope: "local",
  }];
  const structuralNotes = ["No shared structural flaw; export value is a localized omission."];

  const handoff = createHandoff({
    capture, brief, reviewers: f.reviewers, findings: actionable, deferredFindings, structuralNotes,
  });
  assert.equal(handoff.payload.findings[0].valueProfile, "must-fix");
  assert.equal(handoff.payload.deferredFindings[0].valueProfile, "diminishing-returns");
  assert.deepEqual(handoff.payload.structuralNotes, structuralNotes);

  // CLI round-trip preserves optional deferredFindings and structuralNotes.
  const captureFile = path.join(f.artifacts, "capture.json");
  const reviewFile = path.join(f.artifacts, "review.json");
  const output = path.join(f.artifacts, "handoff.json");
  writeFileSync(captureFile, JSON.stringify(capture));
  writeFileSync(reviewFile, JSON.stringify({
    reviewers: f.reviewers, findings: actionable, deferredFindings, structuralNotes,
  }));
  execFileSync(process.execPath, [
    exporter,
    "--capture", captureFile,
    "--brief", f.briefFile,
    "--brief-hash", brief.hash,
    "--review", reviewFile,
    "--output", output,
  ]);
  assert.deepEqual(readHandoff(output), handoff);

  // Non-blocking valueProfile is rejected in actionable findings.
  for (const valueProfile of DEFERRED_VALUE_PROFILES) {
    assert.throws(() => createHandoff({
      capture, brief, reviewers: f.reviewers,
      findings: [{ ...actionable[0], valueProfile }],
    }), /REVIEW_HANDOFF_INVALID/);
  }
  // Actionable valueProfile or missing classification is rejected in deferredFindings.
  assert.throws(() => createHandoff({
    capture, brief, reviewers: f.reviewers, findings: actionable,
    deferredFindings: [{ ...deferredFindings[0], valueProfile: "worth-fixing" }],
  }), /REVIEW_HANDOFF_INVALID/);
  assert.throws(() => createHandoff({
    capture, brief, reviewers: f.reviewers, findings: actionable,
    deferredFindings: [{ key: "missing-axes", path: "value.cjs", severity: "low", title: "T", evidence: "E", sources: ["Codex"] }],
  }), /REVIEW_HANDOFF_INVALID/);
  // Duplicate (path, key) across findings and deferredFindings is rejected.
  assert.throws(() => createHandoff({
    capture, brief, reviewers: f.reviewers, findings: actionable,
    deferredFindings: [{ ...deferredFindings[0], key: "wrong-export" }],
  }), /Duplicate finding identity/);
});

test("Beads logger rejects non-blocking valueProfile before touching the database", async () => {
  const baseFinding = {
    causalKey: "value/theoretical-nit",
    title: "Theoretical nit",
    location: "value.cjs:1",
    severity: "low",
    kind: "substantive defect",
    sources: ["Codex"],
    rootCause: "Speculative precondition",
    impact: "Unreachable under supported callers",
    evidence: "Static inspection",
    recommendation: "None",
  };
  for (const valueProfile of DEFERRED_VALUE_PROFILES) {
    await assert.rejects(
      logFindings({ cwd: "/nonexistent" }, { findings: [{ ...baseFinding, valueProfile }] }),
      /Invalid final finding: Only actionable findings/,
    );
  }
  await assert.rejects(
    logFindings({ cwd: "/nonexistent" }, { findings: [{ ...baseFinding, origin: "bogus" }] }),
    /Invalid final finding: Invalid origin/,
  );
});

test("triage assignment schema enforces required classification and non-required guard for deferred findings", () => {
  const assignment = {
    id: "001-triage",
    role: "triage",
    fingerprint: "pinned",
    findings: [
      { id: "f-code", severity: "medium" },
      { id: "requirement-value", required: true, severity: "high" },
    ],
  };
  const envelope = { assignmentId: assignment.id, fingerprint: assignment.fingerprint };
  assert.doesNotThrow(() => assertResult(assignment, {
    ...envelope,
    decisions: [
      {
        id: "f-code",
        status: "deferred",
        origin: "pre-existing",
        riskProfile: "theoretical-edge-case",
        valueProfile: "diminishing-returns",
        rootCauseScope: "local",
        evidence: "Pre-existing theoretical edge case with high churn cost.",
      },
      { id: "requirement-value", status: "actionable", evidence: "Requirement remains unmet." },
    ],
  }));
  // Cannot defer a required finding.
  assert.throws(() => assertResult(assignment, {
    ...envelope,
    decisions: [
      { id: "f-code", status: "rejected", evidence: "Not reproducible." },
      {
        id: "requirement-value",
        status: "deferred",
        origin: "newly-introduced",
        riskProfile: "happy-path",
        valueProfile: "questionable",
        evidence: "Attempting to defer required gate.",
      },
    ],
  }), /required acceptance or validation findings cannot be deferred/);
  // Cannot defer without origin, riskProfile and valueProfile.
  assert.throws(() => assertResult(assignment, {
    ...envelope,
    decisions: [
      { id: "f-code", status: "deferred", evidence: "Missing classification." },
      { id: "requirement-value", status: "actionable", evidence: "Unmet." },
    ],
  }), /deferred findings require origin, riskProfile, and valueProfile/i);
  // A new regression cannot use the scope exception.
  assert.throws(() => assertResult(assignment, {
    ...envelope,
    decisions: [
      {
        id: "f-code",
        status: "deferred",
        origin: "newly-introduced",
        riskProfile: "level-1-failure",
        valueProfile: "worth-fixing",
        evidence: "Contradictory value profile.",
      },
      { id: "requirement-value", status: "actionable", evidence: "Unmet." },
    ],
  }), /only unrelated pre-existing defects/);
});

test("scope deferral preserves real defects without relaxing the value rules for new or required findings", () => {
  const decide = (finding, fields) => assertResult({
    id: "triage", role: "triage", fingerprint: "base",
    contract: { acceptanceCriteria: [{ id: "export" }] }, findings: [finding],
  }, {
    assignmentId: "triage", fingerprint: "base",
    decisions: [{ id: finding.id, evidence: "Compared the old and current callers.", ...fields }],
  });
  const code = { id: "f-code", severity: "critical" };
  for (const valueProfile of ACTIONABLE_VALUE_PROFILES) {
    const deferred = { status: "deferred", origin: "pre-existing", riskProfile: "happy-path", valueProfile };
    assert.doesNotThrow(() => decide(code, deferred));
    for (const field of ["origin", "riskProfile", "valueProfile"]) {
      const missing = { ...deferred };
      delete missing[field];
      assert.throws(() => decide(code, missing), /deferred findings require origin, riskProfile, and valueProfile/);
    }
    assert.throws(() => decide(code, { ...deferred, origin: "newly-introduced" }), /only unrelated pre-existing defects/);
    for (const id of ["requirement-export", "validation-suite"]) {
      assert.throws(() => decide({ id, required: true }, deferred), /required acceptance or validation/);
    }
    const repair = { ...deferred, status: "actionable" };
    assert.throws(() => decide(code, repair), /pre-existing/);
    assert.throws(() => decide(code, { ...repair, criterionId: "unrelated" }), /Malformed triage/);
    assert.doesNotThrow(() => decide(code, { ...repair, criterionId: "export" }));
    const prior = { ...code, ...deferred };
    assert.throws(() => decide(prior, { status: "actionable", valueProfile }), /pre-existing/);
    const rediscovered = { ...prior, status: "unresolved", history: [deferred, { event: "reported" }] };
    assert.throws(() => decide(rediscovered, { status: "actionable", origin: "newly-introduced" }), /reclassify/);
    assert.doesNotThrow(() => decide(prior, { ...repair, origin: "newly-introduced",
      evidence: "The changed export now passes null to this previously unreachable branch." }));
    const selected = { ...code, promotionReason: "User selected this exact finding." };
    assert.throws(() => decide(selected, deferred), /only unrelated pre-existing defects/);
    assert.doesNotThrow(() => decide(selected, repair));
    assert.doesNotThrow(() => decide({ id: "requirement-export", required: true }, repair));
    assert.throws(() => decide({ id: "validation-suite", required: true }, repair), /pre-existing/);
  }
});

test("reopening a deferred claim requires an explicit reassessment of its value", () => {
  const assignment = { id: "triage", role: "triage", fingerprint: "current",
    findings: [{ id: "f", valueProfile: "questionable" }] };
  const decide = fields => assertResult(assignment, {
    assignmentId: assignment.id, fingerprint: assignment.fingerprint,
    decisions: [{ id: "f", status: "actionable", evidence: "A supported caller now hits this path.", ...fields }],
  });
  assert.throws(() => decide({}), /reclassify the deferred finding/);
  for (const valueProfile of ACTIONABLE_VALUE_PROFILES) assert.doesNotThrow(() => decide({ valueProfile }));
});

test("a real pre-existing defect stays in the handoff and out of repair even when fresh reviewers repeat it", async t => {
  const f = repoFixture(t);
  const old = { key: "zero-discarded", path: "first.cjs", severity: "critical", title: "Zero is lost",
    evidence: "first([0]) returns 'empty' at the pinned base and at the tip. The changed export has no caller here." };
  f.reviewers[1].report = old.evidence;
  const classification = { origin: "pre-existing", riskProfile: "happy-path", valueProfile: "must-fix", rootCauseScope: "local" };
  const handoff = createHandoff({
    capture: await f.capture(), brief: readBrief(f.briefFile), reviewers: f.reviewers,
    findings: [
      { key: "wrong-export", path: "value.cjs", severity: "low", title: "Wrong export", evidence: "Exports 1.", sources: ["Claude"] },
      { ...old, ...classification, sources: ["Codex"] },
    ],
  });
  let run = await runUntilBoundary((await f.start(handoff)).directory);
  const [target, legacy] = run.pending.assignment.findings;
  assert.match(run.pending.assignment.instructions, /Defer verified pre-existing defects by default/);
  const repair = { id: target.id, status: "actionable", origin: "pre-existing", criterionId: "value",
    valueProfile: "must-fix", evidence: "Neither the base nor the tip exports 2, which the user explicitly requires." };
  const defer = { id: legacy.id, status: "deferred", ...classification, evidence: old.evidence };
  await assert.rejects(respond(run, { decisions: [repair, { id: legacy.id, status: "actionable", evidence: "Critical." }] }),
    /pre-existing/, "Omitting a known origin must not expand the repair");
  run = await respond(run, { decisions: [repair, defer] });
  assert.equal(run.pending.role, "repair");
  assert.deepEqual(run.pending.assignment.findings.map(f => f.id), [target.id]);
  assert.equal(run.pending.assignment.findings[0].history.at(-1).criterionId, "value");
  writeFileSync(path.join(f.root, "value.cjs"), "module.exports = 2;\n");
  run = await respond(run, { workspaceEdits: [{ path: "value.cjs", reason: "Export 2", findingIds: [target.id] }] });
  for (let pass = 0; pass < 2; pass++) {
    assert.equal(run.pending.role, "review");
    run = await respond(run, { complete: true, findings: [{ ...old, severity: "high" }],
      acceptance: [{ criterionId: "value", status: "satisfied", evidence: "Export and receipt agree.", validationIds: ["unit"] }] });
    assert.equal(run.pending.role, "triage");
    run = await respond(run, { decisions: [{ id: target.id, status: "fixed", evidence: "Export 2 passed." }, defer] });
  }
  assert.equal(run.phase, "CONVERGED", JSON.stringify(run.outcome));
  assert.equal(run.round, 1);
  assert.equal(run.validation.length, 1);
  assert.deepEqual(status(run).filesChanged, ["value.cjs"]);
  assert.deepEqual(status(run).deferredFindings, [{ id: legacy.id, ...old, ...classification }]);
});

for (const [priorPath, priorKey, rediscovered] of [
  ["value.cjs", "initial-nit", false],
  ["other.cjs", "theoretical-freeze", false],
  ["value.cjs", "theoretical-freeze", true],
]) test(`post-repair triage matches value.cjs/theoretical-freeze against deferred ${priorPath}/${priorKey}`, async (t) => {
  const f = repoFixture(t);
  const capture = await f.capture();
  const handoff = createHandoff({
    capture,
    brief: readBrief(f.briefFile),
    reviewers: f.reviewers,
    findings: [{
      key: "wrong-export",
      path: "value.cjs",
      severity: "high",
      title: "Wrong export",
      evidence: "Exports 1 instead of 2.",
      sources: ["Claude"],
      origin: "newly-introduced",
      riskProfile: "happy-path",
      valueProfile: "must-fix",
      rootCauseScope: "local",
    }],
    deferredFindings: [{
      key: priorKey,
      path: priorPath,
      severity: "low",
      title: "Pre-existing defensive nit",
      evidence: "Not worth touching in this change.",
      sources: ["Codex"],
      origin: "pre-existing",
      riskProfile: "theoretical-edge-case",
      valueProfile: "negative-value",
      rootCauseScope: "local",
    }],
    structuralNotes: ["Simple local export value omission."],
  });

  let run = await runUntilBoundary((await f.start(handoff)).directory);
  assert.equal(run.pending.assignment.role, "triage");
  // Only actionable findings entered the ledger; deferredFindings remain visible in priorReview.
  assert.equal(run.pending.assignment.findings.length, 1);
  assert.equal(run.pending.assignment.findings[0].key, "wrong-export");
  assert.equal(run.pending.assignment.findings[0].valueProfile, "must-fix");
  assert.equal(run.pending.assignment.priorReview.deferredFindings.length, 1);
  assert.deepEqual(run.pending.assignment.priorReview.structuralNotes, ["Simple local export value omission."]);

  const exportId = run.pending.assignment.findings[0].id;
  for (const valueProfile of DEFERRED_VALUE_PROFILES) {
    await assert.rejects(submit(run.directory, run.pending.id, {
      assignmentId: run.pending.id, fingerprint: run.fingerprint.fingerprint,
      decisions: [{ id: exportId, status: "actionable", valueProfile, evidence: "Conflicting priority." }],
    }), /Only actionable findings/);
  }
  // Rejected submissions leave the same assignment open for correction.
  run = await respond(run, {
    decisions: [{
      id: exportId,
      status: "actionable",
      origin: "newly-introduced",
      riskProfile: "happy-path",
      valueProfile: "must-fix",
      rootCauseScope: "local",
      evidence: "Confirmed value.cjs exports 1 instead of 2.",
    }],
  });
  assert.equal(run.pending.assignment.role, "repair");
  assert.doesNotMatch(run.pending.assignment.instructions, /independently classify|defer non-required/i);
  assert.equal(run.round, 1);

  writeFileSync(path.join(run.pending.overlay, "value.cjs"), "module.exports = 2;\n");
  run = await respond(run, {
    workspaceEdits: [{ path: "value.cjs", reason: "Export 2 as required", findingIds: [exportId] }],
  });
  assert.equal(run.pending.assignment.role, "review");
  assert.equal(run.pending.assignment.priorReview, undefined);
  assert.equal(run.pending.assignment.findings, undefined);
  assert.match(run.pending.assignment.instructions, /Leave prioritization and deferral to triage/);
  assert.doesNotMatch(run.pending.assignment.instructions, /independently classify|defer non-required/i);

  // First fresh post-repair reviewer raises a theoretical edge case on the repaired path.
  const theoreticalFinding = {
    key: "theoretical-freeze",
    path: "value.cjs",
    severity: "medium",
    title: "Module export is not deeply frozen against hostile monkeypatching",
    evidence: "Primitive export is fine, theoretical concern if consumer mutates module cache.",
  };
  const satisfied = [{
    criterionId: "value",
    status: "satisfied",
    evidence: "Exports 2 and unit check passed.",
    validationIds: ["unit"],
  }];
  run = await respond(run, { complete: true, findings: [theoreticalFinding], acceptance: satisfied });
  assert.equal(run.pending.assignment.role, "triage");
  const nit = run.pending.assignment.findings.find((item) => item.key === theoreticalFinding.key);
  assert.ok(nit, "the fresh report should be available to triage");
  const nitId = nit.id;
  assert.equal(nit.reportEvidence, theoreticalFinding.evidence);
  if (rediscovered) {
    assert.deepEqual(pickClassification(nit), pickClassification(handoff.payload.deferredFindings[0]));
    assert.equal(nit.history[0].handoffHash, handoff.hash);
    assert.equal(nit.history[0].status, "deferred");
    assert.equal(nit.history[0].evidence, handoff.payload.deferredFindings[0].evidence);
    assert.deepEqual(nit.history[0].sources, ["Codex"]);
    assert.equal(nit.sources, undefined);
    assert.equal(nit.history[1].event, "reported");
    await assert.rejects(submit(run.directory, run.pending.id, {
      assignmentId: run.pending.id, fingerprint: run.fingerprint.fingerprint,
      decisions: [
        { id: exportId, status: "fixed", evidence: "Export is now correct." },
        { id: nitId, status: "actionable", evidence: "The reviewer raised this again." },
      ],
    }), /reclassify the deferred finding/);
  } else {
    assert.equal(nit.valueProfile, undefined);
    assert.equal(nit.history[0].event, "reported");
  }

  // Deferring the theoretical finding settles finding-on-repaired-path without starting Round 2!
  run = await respond(run, {
    decisions: [
      { id: exportId, status: "fixed", evidence: "value.cjs exports 2 and unit validation passed." },
      {
        id: nitId,
        status: "deferred",
        origin: "pre-existing",
        riskProfile: "theoretical-edge-case",
        valueProfile: "diminishing-returns",
        rootCauseScope: "local",
        evidence: "Guarding module cache tampering adds bloat for a theoretical edge case.",
      },
    ],
  });
  assert.equal(run.round, 1, "Deferring a diminishing-returns finding must not start another repair round");
  assert.equal(run.pending.assignment.role, "review", "Loop should proceed straight to second terminal review");
  assert.equal(status(run).deferredFindings.length, 1);
  assert.equal(status(run).deferredFindings[0].valueProfile, "diminishing-returns");

  // Second terminal reviewer ALSO mentions the same theoretical edge case; triage reassesses
  // without a bogus rejection-disputed stall signal and confirms deferral -> CONVERGED.
  run = await respond(run, { complete: true, findings: [theoreticalFinding], acceptance: satisfied });
  assert.equal(run.pending.assignment.role, "triage");
  assert.equal(run.pending.assignment.recoveryContext.signals.length, 0, "Re-reporting a deferred finding must not trigger a bogus rejection-disputed stall");
  const repeated = run.pending.assignment.findings.find(item => item.id === nitId);
  assert.equal(repeated.valueProfile, "diminishing-returns");
  assert.equal(repeated.history.filter(item => item.event === "imported-review").length, rediscovered ? 1 : 0);
  run = await respond(run, {
    decisions: [
      { id: exportId, status: "fixed", evidence: "Still exports 2 and validation passes." },
      {
        id: nitId,
        status: "deferred",
        origin: "pre-existing",
        riskProfile: "theoretical-edge-case",
        valueProfile: "diminishing-returns",
        rootCauseScope: "local",
        evidence: "Second reviewer raised the same theoretical module-cache concern; still diminishing returns.",
      },
    ],
  });
  assert.equal(run.phase, "CONVERGED", JSON.stringify(run.outcome));
  assert.equal(run.round, 1);
  assert.equal(run.reports.length, 2);
  const finalStatus = status(run);
  assert.equal(finalStatus.deferredFindings.length, 1);
  assert.equal(finalStatus.deferredFindings[0].key, "theoretical-freeze");
  assert.equal(finalStatus.deferredFindings[0].origin, "pre-existing");
  assert.equal(finalStatus.deferredFindings[0].riskProfile, "theoretical-edge-case");
  assert.equal(finalStatus.deferredFindings[0].valueProfile, "diminishing-returns");
  assert.equal(finalStatus.deferredFindings[0].rootCauseScope, "local");
});
