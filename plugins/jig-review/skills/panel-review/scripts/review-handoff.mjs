#!/usr/bin/env node
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { readBrief, validateBrief } from "./review-brief.mjs";
import { CLASSIFICATION_FIELDS, validateClassification } from "./review-classification.mjs";
import { isWithin } from "./git-runtime.mjs";
import { reviewApplicability } from "./review-applicability.mjs";
import { captureFingerprint } from "./scope-fingerprint.mjs";
import { isExcludedPath, normalizeExcludePaths } from "./review-exclusions.mjs";
import { REVIEWER_LABELS as REVIEWER_NAMES } from "./review-options.mjs";
import { isMainModule, withSignalCancellation } from "./signal-cancellation.mjs";

const MAX_HANDOFF_BYTES = 4 * 1024 * 1024;
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const text = value => typeof value === "string" && value.trim().length > 0;
const hex = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const fail = message => { throw new Error(`REVIEW_HANDOFF_INVALID: ${message}`); };
function fields(value, names) {
  if (!value || Array.isArray(value) || typeof value !== "object"
      || Object.keys(value).some(key => !names.includes(key)) || names.some(key => !Object.hasOwn(value, key))) fail(`Expected fields: ${names.join(", ")}`);
}
function readInput(file) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > MAX_HANDOFF_BYTES) fail("Input must be a regular file of at most 4 MiB.");
  const bytes = readFileSync(file);
  if (bytes.length > MAX_HANDOFF_BYTES) fail("Input exceeds 4 MiB.");
  return JSON.parse(bytes);
}
function validateFinding(f, { c, completed, keys, version, deferred }) {
  const base = ["key", "path", "severity", "title", "evidence", "sources"];
  const optional = version === 2 && f && typeof f === "object"
    ? CLASSIFICATION_FIELDS.filter(name => Object.hasOwn(f, name) && f[name] !== undefined)
    : [];
  const allowed = deferred
    ? [...base, "origin", "riskProfile", "valueProfile", ...(f && Object.hasOwn(f, "rootCauseScope") && f.rootCauseScope !== undefined ? ["rootCauseScope"] : [])]
    : [...base, ...optional];
  fields(f, allowed);
  if (![f.key, f.path, f.title, f.evidence].every(text) || !["critical", "high", "medium", "low"].includes(f.severity)
      || /[\\\0\r\n]/.test(f.path) || /^[A-Za-z]:/.test(f.path) || path.posix.isAbsolute(f.path)
      || f.path.split("/").some(part => !part || part === "." || part === ".." || part.toLowerCase() === ".git")
      || isExcludedPath(f.path, c.excludePaths)
      || !Array.isArray(f.sources) || !f.sources.length || new Set(f.sources).size !== f.sources.length
      || f.sources.some(source => !completed.has(source))) fail("Invalid or excluded finding, or unsupported source attribution.");
  const classificationError = validateClassification(f, deferred ? { requireDeferred: true } : { actionableOnly: true });
  if (classificationError) fail(classificationError);
  const key = JSON.stringify([f.path, f.key]);
  if (keys.has(key)) fail("Duplicate finding identity.");
  keys.add(key);
}
export function validateHandoff(handoff) {
  fields(handoff, ["version", "payload", "hash"]);
  if (![1, 2].includes(handoff.version) || !hex(handoff.hash) || digest(handoff.payload) !== handoff.hash) fail("Version or content hash mismatch.");
  const p = handoff.payload;
  fields(p, [
    "capture", "brief", "reviewers", "findings",
    ...(handoff.version === 2 ? ["applicability"] : []),
    ...(handoff.version === 2 && p && Object.hasOwn(p, "deferredFindings") && p.deferredFindings !== undefined ? ["deferredFindings"] : []),
    ...(handoff.version === 2 && p && Object.hasOwn(p, "structuralNotes") && p.structuralNotes !== undefined ? ["structuralNotes"] : []),
  ]);
  const c = p.capture;
  if (!c || c.complete !== true || !Array.isArray(c.issues) || c.issues.length || !hex(c.fingerprint)
      || !text(c.repoRoot) || !path.isAbsolute(c.repoRoot) || !["working-tree", "branch"].includes(c.scope)
      || (c.scope === "branch" && (!/^[a-f0-9]{40,64}$/.test(c.baseOid ?? "")
        || (c.includeWorkingTree !== true && c.checkoutClean !== true)))) fail("A complete concrete scope capture is required.");
  for (const key of ["explicitExcludePaths", "reviewIgnorePaths", "excludePaths"]) {
    if (!Array.isArray(c[key]) || JSON.stringify(normalizeExcludePaths(c[key])) !== JSON.stringify(c[key])) fail(`Invalid ${key}.`);
  }
  fields(p.brief, ["hash", "brief"]);
  if (!hex(p.brief.hash)) fail("Invalid brief hash.");
  validateBrief(p.brief.brief);
  if (!Array.isArray(p.reviewers) || !p.reviewers.length || p.reviewers.length > REVIEWER_NAMES.length) fail("Reviewer outcomes are required.");
  const completed = new Set(), names = new Set();
  for (const r of p.reviewers) {
    fields(r, ["name", "status", "coverage", "limitations", "report", ...(handoff.version === 2 && r && Object.hasOwn(r, "identity") ? ["identity"] : [])]);
    if (r.identity !== undefined && (!r.identity || Array.isArray(r.identity) || typeof r.identity !== "object"
        || !Object.keys(r.identity).length || Object.entries(r.identity).some(([key, value]) =>
          !["model", "effort", "runtime", "toolVersion", "assignmentId"].includes(key) || !text(value)))) fail("Invalid reviewer identity.");
    if (!REVIEWER_NAMES.includes(r.name) || names.has(r.name)
        || !["completed", "failed", "timed out", "not started"].includes(r.status)
        || !["complete", "limited", "reviewer-attested", "none"].includes(r.coverage)
        || !Array.isArray(r.limitations) || !r.limitations.every(text) || typeof r.report !== "string") fail("Invalid reviewer outcome.");
    names.add(r.name);
    if (r.status === "completed") {
      if (!text(r.report) || r.coverage === "none") fail("A completed reviewer needs a frozen report and coverage.");
      completed.add(r.name);
    } else if (r.coverage !== "none") fail("An incomplete reviewer cannot claim coverage.");
  }
  if (!completed.size) fail("No completed reviewer report.");
  if (!Array.isArray(p.findings) || p.findings.length > 128) fail("At most 128 adjudicated findings are supported.");
  const keys = new Set();
  for (const f of p.findings) validateFinding(f, { c, completed, keys, version: handoff.version, deferred: false });
  if (p.deferredFindings !== undefined) {
    if (!Array.isArray(p.deferredFindings) || p.deferredFindings.length > 128) fail("At most 128 deferred findings are supported.");
    for (const f of p.deferredFindings) validateFinding(f, { c, completed, keys, version: handoff.version, deferred: true });
  }
  if (p.structuralNotes !== undefined) {
    if (!Array.isArray(p.structuralNotes) || p.structuralNotes.length > 32 || !p.structuralNotes.every(text)) {
      fail("Structural notes must be an array of at most 32 non-empty strings.");
    }
  }
  if (handoff.version === 2 && digest(p.applicability) !== digest(applicability(p))) fail("Applicability identity mismatch.");
  if (Buffer.byteLength(JSON.stringify(handoff)) > MAX_HANDOFF_BYTES) fail("Handoff exceeds 4 MiB.");
  return handoff;
}
function serializeHandoff(handoff) {
  const pretty = `${JSON.stringify(handoff, null, 2)}\n`;
  if (Buffer.byteLength(pretty) <= MAX_HANDOFF_BYTES) return pretty;
  const compact = `${JSON.stringify(handoff)}\n`;
  if (Buffer.byteLength(compact) <= MAX_HANDOFF_BYTES) return compact;
  const exact = JSON.stringify(handoff);
  if (Buffer.byteLength(exact) <= MAX_HANDOFF_BYTES) return exact;
  fail("Handoff exceeds 4 MiB.");
}
function applicability({ capture, brief, reviewers }) {
  if (!capture || !brief || !Array.isArray(reviewers) || reviewers.some(r => !r || typeof r !== "object")) fail("Capture, brief and reviewer outcomes are required.");
  return reviewers.map(reviewer => reviewApplicability(capture, brief.hash, "panel-discovery-v1",
    { name: reviewer.name, status: reviewer.status, identity: reviewer.identity ?? null }, reviewer.coverage));
}
export function createHandoff({ capture, brief, reviewers, findings, deferredFindings, structuralNotes }) {
  const payload = structuredClone({
    capture, brief, reviewers, findings,
    ...(deferredFindings !== undefined ? { deferredFindings } : {}),
    ...(structuralNotes !== undefined ? { structuralNotes } : {}),
  });
  payload.applicability = applicability(payload);
  return validateHandoff({ version: 2, payload, hash: digest(payload) });
}
export const readHandoff = file => validateHandoff(readInput(file));

// Recompute the original review mode, including committed-only branch scope.
// The loop may then pin its own branch-including-worktree capture for repairs.
export async function verifyHandoffScope(handoff, cwd, { signal } = {}) {
  signal?.throwIfAborted();
  validateHandoff(handoff);
  const c = handoff.payload.capture;
  if (realpathSync(cwd) !== realpathSync(c.repoRoot)) throw new Error("REVIEW_HANDOFF_STALE: repository differs; no discovery review was started.");
  const current = await captureFingerprint({ cwd, scope: c.scope, base: c.baseOid,
    includeWorkingTree: c.includeWorkingTree === true, excludePaths: c.explicitExcludePaths, timeoutMs: 300000, signal });
  signal?.throwIfAborted();
  if (!current.complete || current.fingerprint !== c.fingerprint
      || current.headOid !== c.headOid || current.baseOid !== c.baseOid
      || current.mergeBaseOid !== c.mergeBaseOid
      || (c.scope === "branch" && c.includeWorkingTree !== true && current.checkoutClean !== true)
      || (handoff.version === 2 && JSON.stringify(current.reviewedContent ?? null) !== JSON.stringify(c.reviewedContent ?? null))
      || current.reviewIgnoreRevision !== c.reviewIgnoreRevision
      || JSON.stringify(current.excludePaths) !== JSON.stringify(c.excludePaths)) {
    throw new Error("REVIEW_HANDOFF_STALE: reviewed scope, source, or index changed; reconcile the findings and refresh the handoff explicitly. No discovery review was started.");
  }
  return current;
}

if (isMainModule(import.meta.url)) {
  try {
    const args = process.argv.slice(2), flags = {};
    for (let i = 0; i < args.length; i += 2) {
      if (!["--capture", "--brief", "--brief-hash", "--review", "--output"].includes(args[i]) || flags[args[i]] || !args[i + 1]) fail("Usage: review-handoff.mjs --capture <artifacts>/capture.json --brief <artifacts>/brief.json --brief-hash <sha256> --review <artifacts>/review.json --output <artifacts>/handoff.json");
      flags[args[i]] = args[i + 1];
    }
    if (Object.keys(flags).length !== 5) fail("All five arguments are required.");
    const review = readInput(flags["--review"]);
    fields(review, [
      "reviewers", "findings",
      ...(review && Object.hasOwn(review, "deferredFindings") ? ["deferredFindings"] : []),
      ...(review && Object.hasOwn(review, "structuralNotes") ? ["structuralNotes"] : []),
    ]);
    const handoff = createHandoff({ capture: readInput(flags["--capture"]), brief: readBrief(flags["--brief"], flags["--brief-hash"]), ...review });
    await withSignalCancellation(
      "review-handoff",
      (signal) => verifyHandoffScope(handoff, handoff.payload.capture.repoRoot, { signal }),
    );
    const output = path.join(realpathSync(path.dirname(path.resolve(flags["--output"]))), path.basename(flags["--output"]));
    const root = realpathSync(handoff.payload.capture.repoRoot);
    if (isWithin(output, root)) fail("Write the handoff outside the reviewed checkout.");
    writeFileSync(output, serializeHandoff(handoff), { flag: "wx", mode: 0o600 });
    process.stdout.write(`${JSON.stringify({ handoff: output, hash: handoff.hash })}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = error?.timedOut ? 124 : 1;
  }
}
