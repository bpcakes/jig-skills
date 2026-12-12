import { normalizeCommitMessage } from "./commit-messages.mjs";
import { RECOVERY_ROUTES, STRATEGY_PATTERN } from "./recovery-policy.mjs";
import {
  ACTIONABLE_VALUE_PROFILES,
  DEFERRED_VALUE_PROFILES,
  FINDING_ORIGINS,
  RISK_PROFILES,
  ROOT_CAUSE_SCOPES,
  VALUE_PROFILES,
  isDeferredValueProfile,
  validateClassification,
} from "../../panel-review/scripts/review-classification.mjs";

export const SEVERITY_RANK = Object.freeze({ critical: 0, high: 1, medium: 2, low: 3 });

const text = { type: "string", minLength: 1 };
const strategyKey = { ...text, pattern: STRATEGY_PATTERN };
const object = (properties, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
const array = (items, extra = {}) => ({ type: "array", items, ...extra });
const choice = values => values.length ? { type: "string", enum: values } : false;

// A confirmed defect can be outside this change even when it is worth fixing.
// Explicit selections and acceptance requirements already carry repair authority.
const explicitlyRequested = finding => Boolean(finding.promotionReason || (finding.required && finding.id.startsWith("requirement-")));
const canDeferByScope = finding => !finding.required && !finding.promotionReason;
export const isScopeDeferral = (finding, decision) => canDeferByScope(finding)
  && decision.status === "deferred" && decision.origin === "pre-existing";

// An assignment carries its complete wire contract. Reviewers need no prior
// conversation or controller source to learn names, enum values, or envelopes.
export function resultSchema(assignment) {
  const envelope = { assignmentId: { const: assignment.id }, fingerprint: { const: assignment.fingerprint } };
  let success;
  if (assignment.role === "review") {
    success = object({ ...envelope, complete: { const: true },
      findings: array(object({ key: text, path: text, severity: choice(Object.keys(SEVERITY_RANK)), title: text, evidence: text }), { maxItems: 128 }),
      acceptance: array(object({ criterionId: choice(assignment.contract.acceptanceCriteria.map(c => c.id)),
        status: choice(["satisfied", "unsatisfied", "uncertain"]), evidence: text,
        validationIds: array(choice(assignment.contract.requiredValidation.filter(c => !c.optional).map(c => c.id)), { minItems: 1, uniqueItems: true }) }),
      { minItems: assignment.contract.acceptanceCriteria.length, maxItems: assignment.contract.acceptanceCriteria.length }) });
  } else if (assignment.role === "triage") {
    const ids = predicate => choice(assignment.findings.filter(predicate).map(f => f.id));
    const findingId = choice(assignment.findings.map(f => f.id));
    const unselectedId = ids(f => !explicitlyRequested(f));
    const criterionId = choice(assignment.contract?.acceptanceCriteria?.map(c => c.id) ?? []);
    const decision = (statuses, profiles, { id = findingId, origins = FINDING_ORIGINS, criterionId } = {}) => object({
      id,
      status: choice(statuses),
      evidence: text,
      origin: choice(origins),
      riskProfile: choice(RISK_PROFILES),
      valueProfile: choice(profiles),
      rootCauseScope: choice(ROOT_CAUSE_SCOPES),
      ...(criterionId ? { criterionId } : {}),
    }, ["id", "status", "evidence", ...(statuses.includes("deferred") ? ["origin", "riskProfile", "valueProfile"] : []),
      ...(criterionId ? ["origin", "criterionId"] : [])]);
    const localDiagnoses = Object.keys(RECOVERY_ROUTES).filter(k => ["repair", "reimplement"].includes(RECOVERY_ROUTES[k]));
    const adjudicateDiagnoses = Object.keys(RECOVERY_ROUTES).filter(k => RECOVERY_ROUTES[k] === "adjudicate");
    const otherDiagnoses = Object.keys(RECOVERY_ROUTES).filter(k => !["repair", "reimplement", "adjudicate"].includes(RECOVERY_ROUTES[k]));
    const recovery = { oneOf: [
      object({ diagnosis: choice(localDiagnoses), evidence: text, nextAction: text,
        findingIds: array(findingId, { minItems: 1, uniqueItems: true }), strategy: strategyKey }),
      object({ diagnosis: choice(adjudicateDiagnoses), evidence: text, nextAction: text,
        findingIds: array(findingId, { minItems: 1, uniqueItems: true }), strategy: text },
      ["diagnosis", "evidence", "nextAction", "findingIds"]),
      object({ diagnosis: choice(otherDiagnoses), evidence: text, nextAction: text,
        findingIds: array(findingId, { uniqueItems: true }), strategy: text },
      ["diagnosis", "evidence", "nextAction", "findingIds"]),
    ] };
    success = { oneOf: [object({ ...envelope,
      ...(assignment.validationAssessment ? { validationImpact: array(object({
        assignmentId: choice(assignment.validationAssessment.checks.map(c => c.assignmentId)),
        status: choice(["unaffected", "rerun"]), evidence: text,
      }), { minItems: assignment.validationAssessment.checks.length, maxItems: assignment.validationAssessment.checks.length }) } : {}),
      recovery,
      decisions: array({ oneOf: [
        decision(["actionable"], ACTIONABLE_VALUE_PROFILES, { id: unselectedId, origins: ["newly-introduced"] }),
        decision(["actionable"], ACTIONABLE_VALUE_PROFILES, { id: ids(explicitlyRequested) }),
        ...(criterionId ? [decision(["actionable"], ACTIONABLE_VALUE_PROFILES, {
          id: unselectedId, origins: ["pre-existing"], criterionId,
        })] : []),
        decision(["deferred"], DEFERRED_VALUE_PROFILES, { id: ids(f => !f.required) }),
        decision(["deferred"], ACTIONABLE_VALUE_PROFILES, { id: ids(canDeferByScope), origins: ["pre-existing"] }),
        decision(["rejected", "fixed", "blocked", "awaiting-validation", ...(assignment.sourceChanges ? ["needs-validation"] : [])], VALUE_PROFILES),
      ] },
        { minItems: assignment.findings.length, maxItems: assignment.findings.length }) },
    [...Object.keys(envelope), "decisions", ...(assignment.validationAssessment ? ["validationImpact"] : [])]),
    object({ ...envelope, question: object({ text, recommended: text, evidence: text,
      options: array(text, { minItems: 2, uniqueItems: true }) }, ["text", "recommended", "evidence"]) }),
    ...(assignment.adjudications?.length ? [object({ ...envelope, reopen: object({
      findingId: choice(assignment.adjudications.map(item => item.findingId)), evidence: text }) })] : []),
    ...(assignment.validationRetryAvailable ? [object({ ...envelope, validationRetry: object({ evidence: text }) })] : [])] };
  } else if (assignment.role === "adjudicate") {
    success = object({ ...envelope, verdicts: array(object({ findingId: choice(assignment.findings.map(f => f.id)),
      verdict: choice(["upheld", "rejected", "needs-input"]), evidence: text }),
    { minItems: assignment.findings.length, maxItems: assignment.findings.length }) });
  } else if (assignment.role === "repair") {
    const attribution = { path: text, reason: text, findingIds: array(choice(assignment.findings.map(f => f.id)), { minItems: 1, uniqueItems: true }) };
    const mode = { type: "string", enum: ["0644", "0755"] };
    success = { oneOf: [object({ ...envelope, commitMessage: text, workspaceEdits: array(object({ ...attribution, mode }, Object.keys(attribution)), { minItems: 1, maxItems: 128 }) }, [...Object.keys(envelope), "workspaceEdits"]),
      object({ ...envelope, commitMessage: text, edits: array({ oneOf: [
      object({ ...attribution, content: { type: "string" }, mode }, [...Object.keys(attribution), "content"]),
      object({ ...attribution, delete: { const: true } }),
      object({ ...attribution, mode }),
    ] }, { minItems: 1, maxItems: 128 }) }, [...Object.keys(envelope), "edits"])] };
  } else throw new Error(`No result schema for assignment role: ${assignment.role}`);
  return { $schema: "https://json-schema.org/draft/2020-12/schema", oneOf: [success,
    object({ ...envelope, error: text, retryable: { type: "boolean" }, execution: { type: "string", enum: ["completed", "uncertain"] } }, ["error"])] };
}

// Execute precisely the small schema vocabulary generated above. Fail closed
// if that vocabulary grows: a new keyword must acquire runtime semantics too.
const keywords = new Set(["$schema", "type", "const", "enum", "oneOf", "properties", "required", "additionalProperties", "items", "minItems", "maxItems", "uniqueItems", "minLength", "pattern"]);
function matches(schema, value) {
  if (typeof schema === "boolean") return schema;
  for (const key of Object.keys(schema)) if (!keywords.has(key)) throw new Error(`Unsupported result schema keyword: ${key}`);
  if (schema.oneOf && schema.oneOf.filter(branch => matches(branch, value)).length !== 1) return false;
  if (Object.hasOwn(schema, "const") && value !== schema.const) return false;
  if (schema.enum && !schema.enum.includes(value)) return false;
  if (schema.type === "boolean" && typeof value !== "boolean") return false;
  if (schema.type === "string" && (typeof value !== "string" || [...value].length < (schema.minLength ?? 0)
      || schema.pattern !== undefined && !new RegExp(schema.pattern, "u").test(value))) return false;
  if (schema.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    if (schema.required.some(key => !Object.hasOwn(value, key))) return false;
    if (Object.keys(value).some(key => !Object.hasOwn(schema.properties, key))) return false;
    if (Object.entries(value).some(([key, item]) => !matches(schema.properties[key], item))) return false;
  }
  if (schema.type === "array") {
    if (!Array.isArray(value) || value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? Infinity)) return false;
    if (schema.uniqueItems && new Set(value.map(item => JSON.stringify(item))).size !== value.length) return false;
    if (value.some(item => !matches(schema.items, item))) return false;
  }
  return true;
}
const STRATEGY_HINT = "Malformed triage result: local recovery requires a stable strategy key (lowercase words joined by hyphens).";
const LOCAL_FINDINGS_HINT = "Malformed triage result: local recovery must address actionable in-threshold findings in decisions; omit recovery when dispositions resolve all findings.";
// The schema rejects these two local-recovery mistakes. Name the correction
// instead of the generic mismatch; the result is refused before freezing either way.
function localRecoveryHint(assignment, result) {
  const recovery = assignment.role === "triage" ? result?.recovery : null;
  if (!recovery || typeof recovery !== "object" || !["repair", "reimplement"].includes(RECOVERY_ROUTES[recovery.diagnosis])) return;
  if (typeof recovery.strategy === "string" && !new RegExp(STRATEGY_PATTERN, "u").test(recovery.strategy)) return STRATEGY_HINT;
  if (Array.isArray(recovery.findingIds) && !recovery.findingIds.length) return LOCAL_FINDINGS_HINT;
}
function assertDecisionClassifications(assignment, result) {
  if (assignment.role !== "triage" || !Array.isArray(result?.decisions)) return;
  const findings = new Map(assignment.findings.map(f => [f.id, f]));
  for (const decision of result.decisions) {
    const finding = findings.get(decision?.id);
    const deferred = decision?.status === "deferred";
    const actionable = decision?.status === "actionable";
    if (deferred && finding?.required) {
      throw new Error("Malformed triage result: required acceptance or validation findings cannot be deferred.");
    }
    // A repeat report resets status to unresolved but preserves the previous disposition.
    if (actionable && decision.valueProfile === undefined && (isDeferredValueProfile(finding?.valueProfile)
        || finding?.status === "deferred" || (!finding?.promotionReason && finding?.history?.findLast(h => h.status)?.status === "deferred"))) {
      throw new Error("Malformed triage result: reclassify the deferred finding as must-fix or worth-fixing before repair.");
    }
    if (actionable && finding && !explicitlyRequested(finding)
        && (decision.origin ?? finding.origin) === "pre-existing" && !decision.criterionId) {
      throw new Error("Malformed triage result: defer a pre-existing defect or block an unrelated failed check. For a requested repair cite its pinned criterionId. For a new exposure or regression, supply newly-introduced with evidence.");
    }
    const error = validateClassification(decision, { actionableOnly: actionable });
    if (error) throw new Error(`Malformed triage result: ${error}`);
    if (deferred && (!decision.origin || !decision.riskProfile || !decision.valueProfile)) {
      throw new Error("Malformed triage result: deferred findings require origin, riskProfile, and valueProfile. Preserve the actual fix value.");
    }
    if (deferred && !isDeferredValueProfile(decision.valueProfile) && !(finding && isScopeDeferral(finding, decision))) {
      throw new Error("Malformed triage result: only unrelated pre-existing defects can be deferred at must-fix or worth-fixing. Keep in-scope defects actionable or blocked.");
    }
  }
}
export function assertResult(assignment, result) {
  assertDecisionClassifications(assignment, result);
  if (!matches(resultSchema(assignment), result)) {
    throw new Error(localRecoveryHint(assignment, result) ?? `Malformed ${assignment.role} result: does not match the assignment result schema.`);
  }
  if (result.commitMessage !== undefined) normalizeCommitMessage(result.commitMessage);
  for (const [field, key] of [["acceptance", "criterionId"], ["decisions", "id"], ["validationImpact", "assignmentId"], ["verdicts", "findingId"]]) {
    if (result[field] && new Set(result[field].map(item => item[key])).size !== result[field].length) throw new Error(`Malformed ${assignment.role} result: duplicate ${key}.`);
  }
  if (assignment.role === "triage" && result.recovery) {
    const route = RECOVERY_ROUTES[result.recovery.diagnosis];
    const inThreshold = f => Boolean(f?.required) || !assignment.minSeverity || !f?.severity
      || SEVERITY_RANK[f.severity] <= SEVERITY_RANK[assignment.minSeverity];
    const findings = result.recovery.findingIds.map(id => assignment.findings.find(f => f.id === id));
    if (["repair", "reimplement"].includes(route)
        && findings.some(f => !result.decisions.some(d => d.id === f.id && d.status === "actionable") || !inThreshold(f))) {
      throw new Error(LOCAL_FINDINGS_HINT);
    }
    if (route === "follow-up" && findings.some(f => f.required || assignment.minSeverity && f.severity && inThreshold(f)
        && !result.decisions.some(d => d.id === f.id && ["rejected", "deferred"].includes(d.status) && !f.required))) {
      throw new Error("Malformed triage result: reviewer noise cannot defer in-threshold defects or required acceptance/validation.");
    }
    if (route === "adjudicate" && findings.some(f => f.required || Array.isArray(f.history) && !f.history.some(item => ["rejected", "deferred"].includes(item.status)))) {
      throw new Error("Malformed triage result: adjudication requires disputed, previously rejected or deferred code findings; it cannot waive required gates.");
    }
  }
  return result;
}
