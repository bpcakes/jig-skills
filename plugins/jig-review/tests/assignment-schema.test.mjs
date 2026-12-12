import assert from "node:assert/strict";
import test from "node:test";
import { assertResult, resultSchema, SEVERITY_RANK } from "../skills/review-fix-loop/scripts/assignment-schema.mjs";
import { validateContract } from "../skills/review-fix-loop/scripts/task-contract.mjs";

const base = { id: "assignment-1", fingerprint: "pinned", contract: {
  acceptanceCriteria: [{ id: "behavior" }, { id: "compatibility" }],
  requiredValidation: [{ id: "unit" }, { id: "optional", optional: true }],
}, findings: [{ id: "f-1" }] };

test("adjudication is a distinct read-only result and reopening needs a currently applicable verdict", () => {
  const envelope = { assignmentId: base.id, fingerprint: base.fingerprint };
  const judge = { ...base, role: "adjudicate" };
  const verdict = { findingId: "f-1", verdict: "upheld", evidence: "Concrete boundary reproduction" };
  assert.doesNotThrow(() => assertResult(judge, { ...envelope, verdicts: [verdict] }));
  for (const verdicts of [[], [verdict, verdict], [{ ...verdict, findingId: "unknown" }], [{ ...verdict, verdict: "fixed" }]]) {
    assert.throws(() => assertResult(judge, { ...envelope, verdicts }), /Malformed adjudicate/);
  }
  const reopen = { ...envelope, reopen: { findingId: "f-1", evidence: "New production consumer contradicts prior evidence" } };
  assert.throws(() => assertResult({ ...base, role: "triage" }, reopen), /Malformed triage/);
  assert.doesNotThrow(() => assertResult({ ...base, role: "triage", adjudications: [verdict] }, reopen));
  assert.throws(() => assertResult({ ...base, role: "triage" }, { ...envelope,
    decisions: [{ id: "f-1", status: "blocked", evidence: "A decision is needed" }],
    recovery: { diagnosis: "human-decision", evidence: "Unresolved choice", nextAction: "Ask", findingIds: ["f-1"] } }), /Malformed triage/,
  "Human decisions use the question envelope, which carries the choices and recommendation");
});

test("review wire schema carries the exact envelope, severity vocabulary and required evidence IDs", () => {
  for (const id of [undefined, null, true, 123]) assert.throws(() => validateContract({
    goal: "Contract", nonGoals: [], compatibilityConstraints: [], permittedBehaviorChanges: [],
    acceptanceCriteria: [{ id, description: "Required behavior" }], requiredValidation: [{ id: "unit", argv: ["true"] }],
  }), /Invalid or duplicate acceptanceCriteria ID/);
  const schema = resultSchema({ ...base, role: "review" }).oneOf[0];
  assert.deepEqual(schema.required, ["assignmentId", "fingerprint", "complete", "findings", "acceptance"]);
  assert.equal(schema.properties.assignmentId.const, base.id);
  assert.equal(schema.properties.fingerprint.const, base.fingerprint);
  assert.deepEqual(schema.properties.findings.items.properties.severity.enum, Object.keys(SEVERITY_RANK));
  const acceptance = schema.properties.acceptance;
  assert.equal(acceptance.minItems, 2); assert.equal(acceptance.maxItems, 2);
  assert.deepEqual(acceptance.items.properties.criterionId.enum, ["behavior", "compatibility"]);
  assert.deepEqual(acceptance.items.properties.validationIds.items.enum, ["unit"]);
});

test("triage schema binds decisions to the complete ledger and supports one structured question", () => {
  const [decisions, question] = resultSchema({ ...base, role: "triage" }).oneOf[0].oneOf;
  const [actionable, selected, requiredByContract, deferred, existing, other] = decisions.properties.decisions.items.oneOf;
  for (const variant of [actionable, deferred, other, existing, requiredByContract]) assert.deepEqual(variant.properties.id.enum, ["f-1"]);
  assert.deepEqual(actionable.properties.status.enum, ["actionable"]);
  assert.deepEqual(actionable.properties.valueProfile.enum, ["must-fix", "worth-fixing"]);
  assert.deepEqual(actionable.properties.origin.enum, ["newly-introduced"]);
  assert.deepEqual(deferred.properties.status.enum, ["deferred"]);
  assert.deepEqual(deferred.properties.valueProfile.enum, ["questionable", "diminishing-returns", "negative-value"]);
  assert.deepEqual(deferred.required, ["id", "status", "evidence", "origin", "riskProfile", "valueProfile"]);
  assert.deepEqual(existing.properties.status.enum, ["deferred"]);
  assert.deepEqual(existing.properties.origin.enum, ["pre-existing"]);
  assert.deepEqual(existing.properties.valueProfile.enum, ["must-fix", "worth-fixing"]);
  assert.deepEqual(existing.required, deferred.required);
  assert.equal(selected.properties.id, false);
  assert.deepEqual(requiredByContract.properties.criterionId.enum, ["behavior", "compatibility"]);
  assert.ok(requiredByContract.required.includes("criterionId"));
  assert.deepEqual(other.properties.status.enum, ["rejected", "fixed", "blocked", "awaiting-validation"]);
  assert.equal(decisions.properties.decisions.minItems, 1);
  assert.equal(decisions.properties.decisions.maxItems, 1);
  assert.deepEqual(question.properties.question.required, ["text", "recommended", "evidence"]);
  const empty = resultSchema({ ...base, role: "triage", findings: [] }).oneOf[0].oneOf[0].properties.decisions;
  assert.equal(empty.maxItems, 0);
  for (const variant of empty.items.oneOf) assert.equal(variant.properties.id, false);
});

test("repair schema distinguishes replacement and deletion and requires causal attribution", () => {
  const edits = resultSchema({ ...base, role: "repair" }).oneOf[0].oneOf[1].properties.edits;
  assert.equal(edits.minItems, 1); assert.equal(edits.maxItems, 128);
  const [replace, remove] = edits.items.oneOf;
  assert.deepEqual(replace.required, ["path", "reason", "findingIds", "content"]);
  assert.deepEqual(remove.required, ["path", "reason", "findingIds", "delete"]);
  assert.equal(remove.properties.delete.const, true);
  assert.deepEqual(replace.properties.findingIds.items.enum, ["f-1"]);
  assert.equal(replace.properties.content.minLength, undefined, "An empty replacement file is permitted");
});

test("workspace repairs carry attribution without replacement contents or mixed result formats", () => {
  const assignment = { ...base, role: "repair" }, envelope = { assignmentId: base.id, fingerprint: base.fingerprint };
  const attribution = { path: "value.txt", reason: "Correct the demonstrated defect", findingIds: ["f-1"] };
  assert.doesNotThrow(() => assertResult(assignment, { ...envelope, workspaceEdits: [attribution] }));
  for (const mode of ["0644", "0755"]) assert.doesNotThrow(() => assertResult(assignment, { ...envelope, workspaceEdits: [{ ...attribution, mode }] }));
  for (const fields of [{ workspaceEdits: [] }, { workspaceEdits: [attribution], edits: [{ ...attribution, content: "" }] },
    ...[{ content: "" }, { delete: true }, ...[null, 493, "755", "04755", "0777"].map(mode => ({ mode })), { findingIds: ["unknown"] }, { reason: "" }]
      .map(extra => ({ workspaceEdits: [{ ...attribution, ...extra }] }))]) {
    assert.throws(() => assertResult(assignment, { ...envelope, ...fields }), /Malformed repair/);
  }
});

test("runtime executes the published repair variants, including empty replacements and malformed alternatives", () => {
  const assignment = { ...base, role: "repair" }, envelope = { assignmentId: base.id, fingerprint: base.fingerprint };
  const attribution = { path: "value.txt", reason: "Correct the demonstrated defect", findingIds: ["f-1"] };
  for (const variant of [{ content: "" }, { content: "replacement" }, { delete: true }]) {
    const result = { ...envelope, edits: [{ ...attribution, ...variant }] };
    assert.equal(assertResult(assignment, result), result);
  }
  for (const variant of [{}, { content: "replacement", delete: true }, { content: "", delete: false }, { delete: false },
    { content: null }, { content: "valid", unexpected: true }, { content: "valid", findingIds: ["f-1", "f-1"] },
    { content: "valid", findingIds: ["unknown"] }]) {
    assert.throws(() => assertResult(assignment, { ...envelope, edits: [{ ...attribution, ...variant }] }), /Malformed repair result/);
  }
});

test("repair results accept repository-style messages and reject malformed messages", () => {
  const assignment = { ...base, role: "repair" }, envelope = { assignmentId: base.id, fingerprint: base.fingerprint };
  const edit = { path: "value.txt", reason: "Restore the expected value", findingIds: ["f-1"] };
  for (const variant of [{ workspaceEdits: [edit] }, { edits: [{ ...edit, content: "fixed" }] }]) {
    for (const commitMessage of ["Restore the expected value", "fix(value): restore the expected value\n\nPreserve the consumer contract.",
      "fix(value): restore the expected value\r\n\r\nPreserve the consumer contract.", "Describe a change with a subject that exceeds the suggested length when the repository requires it"]) {
      assert.doesNotThrow(() => assertResult(assignment, { ...envelope, ...variant, commitMessage }));
    }
    for (const commitMessage of [null, 42, "", " \n ", "Fix\0value", "Fix\nBody without a separating blank line"]) {
      assert.throws(() => assertResult(assignment, { ...envelope, ...variant, commitMessage }), /Malformed repair|commitMessage/);
    }
  }
});

test("baseline commit messages are validated and normalized in the task contract", () => {
  const contract = { goal: "Preserve the export", nonGoals: [], compatibilityConstraints: [], permittedBehaviorChanges: [],
    acceptanceCriteria: [{ id: "value", description: "Export the expected value" }], requiredValidation: [{ id: "unit", argv: ["true"] }] };
  const baselineCommitMessage = "fix(value): restore the expected value\n\nPreserve compatibility.";
  assert.equal(validateContract({ ...contract, baselineCommitMessage: ` ${baselineCommitMessage.replaceAll("\n", "\r\n")}\r\n` }).baselineCommitMessage, baselineCommitMessage);
  assert.equal(validateContract(contract).baselineCommitMessage, undefined);
  for (const baselineCommitMessage of [null, 42, "", " \n ", "Fix\0value", "Fix\nMissing blank line"]) {
    assert.throws(() => validateContract({ ...contract, baselineCommitMessage }), /baselineCommitMessage/);
  }
});

test("runtime validates complete review and exclusive triage results before interpretation", () => {
  const envelope = { assignmentId: base.id, fingerprint: base.fingerprint };
  const review = { ...envelope, complete: true, findings: [], acceptance: base.contract.acceptanceCriteria.map(c => ({
    criterionId: c.id, status: "satisfied", evidence: "Checked behavior", validationIds: ["unit"],
  })) };
  assert.doesNotThrow(() => assertResult({ ...base, role: "review" }, review));
  for (const bad of [{ ...review, complete: false }, { ...review, unexpected: true }, { ...review, acceptance: [] },
    { ...review, findings: [{ key: "f", path: "a", title: "Defect", evidence: "Evidence", severity: "P1" }] }]) {
    assert.throws(() => assertResult({ ...base, role: "review" }, bad), /Malformed review result/);
  }
  const triage = { ...envelope, decisions: [{ id: "f-1", status: "actionable", evidence: "Verified" }] };
  const question = { text: "Which behavior?", recommended: "Keep compatibility", evidence: "Conflicting APIs" };
  assert.doesNotThrow(() => assertResult({ ...base, role: "triage" }, triage));
  assert.doesNotThrow(() => assertResult({ ...base, role: "triage" }, { ...envelope, question }));
  assert.throws(() => assertResult({ ...base, role: "triage" }, { ...triage, question }), /Malformed triage result/);
});

test("repair modes allow explicit regular permissions and reject unsafe or ambiguous variants", () => {
  const assignment = { ...base, role: "repair" }, envelope = { assignmentId: base.id, fingerprint: base.fingerprint };
  const attribution = { path: "tool.sh", reason: "Allow direct execution", findingIds: ["f-1"] };
  for (const mode of ["0644", "0755"]) for (const variant of [{ mode }, { mode, content: "#!/bin/sh\nexit 0\n" }]) {
    assert.doesNotThrow(() => assertResult(assignment, { ...envelope, edits: [{ ...attribution, ...variant }] }));
  }
  for (const mode of [null, 493, "755", "100755", "04755", "0777", "bad"]) {
    assert.throws(() => assertResult(assignment, { ...envelope, edits: [{ ...attribution, content: "", mode }] }), /Malformed repair/);
  }
  assert.throws(() => assertResult(assignment, { ...envelope, edits: [{ ...attribution, delete: true, mode: "0755" }] }), /Malformed repair/);
});

test("triage schema and assertResult reject local recovery without actionable in-threshold decisions", () => {
  const assignment = { ...base, role: "triage", minSeverity: "medium", findings: [
    { id: "f-1", severity: "medium", history: [{ status: "rejected" }] },
    { id: "f-low", severity: "low", history: [] },
    { id: "requirement-behavior", required: true, severity: "high", history: [] },
  ] };
  const envelope = { assignmentId: base.id, fingerprint: base.fingerprint };
  const decisions = status => assignment.findings.map(f => ({ id: f.id, status, evidence: "Checked current source and receipts" }));
  for (const diagnosis of ["productive", "local-repair", "wrong-design"]) {
    assert.doesNotThrow(() => assertResult(assignment, { ...envelope, decisions: decisions("actionable"),
      recovery: { diagnosis, strategy: "bind-cleanup-identities", findingIds: ["f-1", "requirement-behavior"], evidence: "Verified cause", nextAction: "Repair boundary" } }));
    for (const bad of [
      { decisions: decisions("fixed"), recovery: { diagnosis, strategy: "bind-cleanup-identities", findingIds: ["f-1"], evidence: "All fixed", nextAction: "Done" } },
      { decisions: decisions("rejected"), recovery: { diagnosis, strategy: "bind-cleanup-identities", findingIds: ["f-1"], evidence: "Rejected", nextAction: "Done" } },
      { decisions: decisions("blocked"), recovery: { diagnosis, strategy: "bind-cleanup-identities", findingIds: ["f-1"], evidence: "Blocked", nextAction: "Park" } },
      { decisions: decisions("actionable"), recovery: { diagnosis, strategy: "bind-cleanup-identities", findingIds: ["f-low"], evidence: "Below threshold", nextAction: "Defer" } },
      { decisions: decisions("actionable"), recovery: { diagnosis, strategy: "bind-cleanup-identities", findingIds: [], evidence: "Empty", nextAction: "Repair" } },
      { decisions: decisions("actionable"), recovery: { diagnosis, findingIds: ["f-1"], evidence: "Missing strategy", nextAction: "Repair" } },
      { decisions: decisions("actionable"), recovery: { diagnosis, strategy: "Invalid_Strategy!", findingIds: ["f-1"], evidence: "Bad key", nextAction: "Repair" } },
    ]) {
      assert.throws(() => assertResult(assignment, { ...envelope, ...bad }), /Malformed triage/);
    }
  }
  assert.throws(() => assertResult(assignment, { ...envelope, decisions: decisions("actionable"),
    recovery: { diagnosis: "reviewer-noise", findingIds: ["f-1"], evidence: "Noise", nextAction: "Follow up" } }), /Malformed triage/);
  assert.throws(() => assertResult(assignment, { ...envelope, decisions: decisions("rejected"),
    recovery: { diagnosis: "reviewer-noise", findingIds: ["requirement-behavior"], evidence: "Noise", nextAction: "Follow up" } }), /Malformed triage/);
  assert.doesNotThrow(() => assertResult(assignment, { ...envelope, decisions: decisions("rejected"),
    recovery: { diagnosis: "reviewer-noise", findingIds: ["f-1"], evidence: "Unsupported claim", nextAction: "No repair" } }));
  assert.throws(() => assertResult(assignment, { ...envelope, decisions: decisions("rejected"),
    recovery: { diagnosis: "disputed-finding", findingIds: [], evidence: "Empty", nextAction: "Judge" } }), /Malformed triage/);
  assert.throws(() => assertResult(assignment, { ...envelope, decisions: decisions("rejected"),
    recovery: { diagnosis: "disputed-finding", findingIds: ["f-low"], evidence: "Never rejected", nextAction: "Judge" } }), /Malformed triage/);
});

test("the published triage schema states the strategy key syntax that submit enforces", () => {
  const assignment = { ...base, role: "triage", findings: [{ id: "f-1", severity: "medium", history: [] }] };
  const local = resultSchema(assignment).oneOf[0].oneOf[0].properties.recovery.oneOf[0];
  assert.deepEqual(local.properties.diagnosis.enum, ["productive", "local-repair", "wrong-design"]);
  assert.ok(local.required.includes("strategy"));
  // Read the rule from the wire schema a worker receives, independently of the controller's validator.
  const published = new RegExp(local.properties.strategy.pattern, "u");
  const submitted = strategy => () => assertResult(assignment, { assignmentId: base.id, fingerprint: base.fingerprint,
    decisions: [{ id: "f-1", status: "actionable", evidence: "Verified" }],
    recovery: { diagnosis: "local-repair", strategy, findingIds: ["f-1"], evidence: "Verified cause", nextAction: "Repair boundary" } });
  // Case and surrounding whitespace are normalized after submission, so the published syntax admits them.
  for (const strategy of ["bind-cleanup-identities", "v2", "RETRY-3", "  Bind-Cleanup-Identities\n"]) {
    assert.equal(published.test(strategy), true, JSON.stringify(strategy));
    assert.doesNotThrow(submitted(strategy), JSON.stringify(strategy));
  }
  for (const strategy of ["Invalid_Strategy!", "two words", "-leading", "trailing-", "double--hyphen", " ", "stratégie"]) {
    assert.equal(published.test(strategy), false, JSON.stringify(strategy));
    assert.throws(submitted(strategy), /stable strategy key \(lowercase words joined by hyphens\)/, JSON.stringify(strategy));
  }
  // Diagnoses that take no repair strategy keep a free-form optional label.
  const routed = resultSchema(assignment).oneOf[0].oneOf[0].properties.recovery.oneOf.slice(1);
  assert.ok(routed.every(branch => branch.properties.strategy.pattern === undefined && !branch.required.includes("strategy")));
});

test("a local recovery that names no finding is told to omit recovery, not given a generic schema error", () => {
  const assignment = { ...base, role: "triage", minSeverity: "low", findings: [{ id: "f-1", severity: "medium", history: [{ status: "rejected" }] }] };
  const result = (status, recovery) => ({ assignmentId: base.id, fingerprint: base.fingerprint,
    decisions: [{ id: "f-1", status, evidence: "Checked current source and receipts" }], recovery });
  for (const diagnosis of ["productive", "local-repair", "wrong-design"]) for (const status of ["fixed", "rejected", "actionable"]) {
    assert.throws(() => assertResult(assignment, result(status, { diagnosis, strategy: "bind-cleanup-identities", findingIds: [],
      evidence: "Nothing left to name", nextAction: "Finish" })),
    /local recovery must address actionable in-threshold findings in decisions; omit recovery when dispositions resolve all findings/);
  }
  // A malformed strategy is named first; other shapes keep the generic diagnostic and never crash the hint.
  assert.throws(() => assertResult(assignment, result("fixed", { diagnosis: "local-repair", strategy: "Not A Key", findingIds: [],
    evidence: "Nothing left to name", nextAction: "Finish" })), /stable strategy key/);
  for (const recovery of [null, "local-repair", [], { diagnosis: "local-repair" }, { diagnosis: "local-repair", findingIds: "f-1", strategy: 7 },
    { diagnosis: "disputed-finding", findingIds: [], evidence: "Empty", nextAction: "Judge" }, { diagnosis: "constructor", findingIds: [] }]) {
    assert.throws(() => assertResult(assignment, result("fixed", recovery)), /does not match the assignment result schema/, JSON.stringify(recovery));
  }
});
