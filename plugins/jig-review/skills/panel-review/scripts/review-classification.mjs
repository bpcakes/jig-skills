// Canonical finding classification axes shared by panel-review (output,
// handoff, Beads logging) and review-fix-loop (triage deferral and ledger).
export const FINDING_ORIGINS = Object.freeze(["newly-introduced", "pre-existing"]);

export const RISK_PROFILES = Object.freeze([
  "happy-path",
  "level-1-failure",
  "level-n-failure",
  "theoretical-edge-case",
]);

export const ACTIONABLE_VALUE_PROFILES = Object.freeze(["must-fix", "worth-fixing"]);

export const DEFERRED_VALUE_PROFILES = Object.freeze([
  "questionable",
  "diminishing-returns",
  "negative-value",
]);

export const VALUE_PROFILES = Object.freeze([
  ...ACTIONABLE_VALUE_PROFILES,
  ...DEFERRED_VALUE_PROFILES,
]);

export const ROOT_CAUSE_SCOPES = Object.freeze(["local", "structural"]);

export const CLASSIFICATION_FIELDS = Object.freeze([
  "origin",
  "riskProfile",
  "valueProfile",
  "rootCauseScope",
]);

export const isActionableValueProfile = (value) => ACTIONABLE_VALUE_PROFILES.includes(value);
export const isDeferredValueProfile = (value) => DEFERRED_VALUE_PROFILES.includes(value);

// Only the parent supplies a promotion reason, separately from reviewer evidence.
// Retain the original value alongside the effective one for audit and follow-up.
export function promoteDeferredFinding(finding, reason) {
  const error = validateClassification(finding, { requireDeferred: true });
  if (error) throw new Error(error);
  if (typeof reason !== "string" || !reason.trim()) throw new Error("A promotion requires a nonblank reason.");
  return { ...finding, originalValueProfile: finding.valueProfile, valueProfile: "worth-fixing", promotionReason: reason.trim() };
}

export function pickClassification(record) {
  if (!record || typeof record !== "object") return {};
  const picked = {};
  for (const field of CLASSIFICATION_FIELDS) {
    if (record[field] !== undefined) picked[field] = record[field];
  }
  return picked;
}

// Validate any supplied classification fields, optionally requiring the
// non-blocking deferral triad or restricting valueProfile to actionable tiers.
export function validateClassification(
  record,
  { actionableOnly = false, requireDeferred = false } = {},
) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return "Classification target must be an object.";
  }
  if (record.origin !== undefined && !FINDING_ORIGINS.includes(record.origin)) {
    return `Invalid origin: expected one of ${FINDING_ORIGINS.join(", ")}.`;
  }
  if (record.riskProfile !== undefined && !RISK_PROFILES.includes(record.riskProfile)) {
    return `Invalid riskProfile: expected one of ${RISK_PROFILES.join(", ")}.`;
  }
  if (record.valueProfile !== undefined && !VALUE_PROFILES.includes(record.valueProfile)) {
    return `Invalid valueProfile: expected one of ${VALUE_PROFILES.join(", ")}.`;
  }
  if (record.rootCauseScope !== undefined && !ROOT_CAUSE_SCOPES.includes(record.rootCauseScope)) {
    return `Invalid rootCauseScope: expected one of ${ROOT_CAUSE_SCOPES.join(", ")}.`;
  }
  if (actionableOnly && record.valueProfile !== undefined && !isActionableValueProfile(record.valueProfile)) {
    return `Only actionable findings (${ACTIONABLE_VALUE_PROFILES.join(", ")}) are permitted here; got ${record.valueProfile}.`;
  }
  if (requireDeferred) {
    if (!FINDING_ORIGINS.includes(record.origin)
        || !RISK_PROFILES.includes(record.riskProfile)
        || !isDeferredValueProfile(record.valueProfile)) {
      return `Deferred findings require origin, riskProfile, and a non-blocking valueProfile (${DEFERRED_VALUE_PROFILES.join(", ")}).`;
    }
  }
  return null;
}
