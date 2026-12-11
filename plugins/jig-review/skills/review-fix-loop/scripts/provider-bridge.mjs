#!/usr/bin/env node
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runAntigravityReview } from "../../panel-review/scripts/antigravity-review.mjs";
import { runClaudeReview } from "../../panel-review/scripts/claude-review.mjs";
import { runCodexReview } from "../../panel-review/scripts/codex-review.mjs";
import { runCursorReview } from "../../panel-review/scripts/cursor-review.mjs";
import { installAdapterCancellation } from "../../panel-review/scripts/adapter-runtime.mjs";
import { TRANSCRIPT_VARIABLE } from "../../panel-review/scripts/review-transcript.mjs";
import { sweepStaleEvidence } from "../../panel-review/scripts/review-evidence.mjs";
import { assertResult } from "./assignment-schema.mjs";
import { reviewAdapterTimeout } from "./review-timeouts.mjs";

const RUNNERS = Object.freeze({ claude: runClaudeReview, codex: runCodexReview, cursor: runCursorReview, antigravity: runAntigravityReview });
// A report that is not valid JSON, or not a valid result, is a formatting
// failure of one attempt, not a provider error: its text (which may quote
// repository content) must not drive permanent-failure classification.
function reportError(message) {
  return Object.assign(new Error(message), { providerError: "", reportError: true });
}
export function parseReport(assignment, report) {
  const text = report.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/, "$1");
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw reportError(`Provider report is not JSON: ${error.message}`);
  }
  try {
    return assertResult(assignment, parsed);
  } catch (error) {
    throw reportError(error.message);
  }
}
// Reviewers tend to drop validationIds when no check has run yet, which makes an
// otherwise complete report invalid, so the acceptance shape is restated in
// prose after the assignment JSON.
function acceptanceContract(assignment) {
  const criteria = assignment.contract.acceptanceCriteria, checks = assignment.contract.requiredValidation.filter(check => !check.optional);
  const ids = items => items.map(item => JSON.stringify(item.id)).join(", ");
  const example = JSON.stringify({ criterionId: criteria[0].id, status: "uncertain", evidence: "...", validationIds: [checks[0].id] });
  return `Include exactly one acceptance entry for each criterion (${ids(criteria)}), each with criterionId, status, evidence, and validationIds. validationIds is a non-empty array naming the required checks (${ids(checks)}) that bear on that criterion; it names checks, not receipts, so include it even when no receipt has been recorded yet. Example entry: ${example}`;
}
const LOG_FIELDS = ["log", "stderrLog"];

// The validation logs an assignment lets its reviewer open. They sit in the run
// directory, which a linked worktree or an assignment copy keeps outside the
// repository, so an adapter that grants reads path by path has to be given them.
function validationLogs(assignment) {
  const checks = Array.isArray(assignment.validationEvidence?.checks) ? assignment.validationEvidence.checks : [];
  return checks.flatMap(check => LOG_FIELDS.map(field => check?.receipt?.[field]))
    .filter(file => typeof file === "string" && path.isAbsolute(file));
}
function assignmentWithStagedLogs(assignment, logs) {
  const copy = structuredClone(assignment);
  for (const { receipt } of copy.validationEvidence?.checks ?? []) {
    if (!receipt) continue;
    for (const field of LOG_FIELDS) {
      const staged = logs.get(receipt[field]);
      if (!staged) continue;
      receipt[field] = staged.path;
      receipt.stagedLogs ??= {};
      receipt.stagedLogs[field] = { retainedBytes: staged.retainedBytes, truncated: staged.truncated };
    }
  }
  return copy;
}

export async function reviewAssignment(request, dependencies = {}) {
  const { sourceRepository, ...assignment } = request ?? {};
  if (!["review", "adjudicate"].includes(assignment?.role) || !Object.hasOwn(RUNNERS, assignment.provider)) throw new Error("Bridge requires a Claude, Codex, Cursor, or Antigravity review or adjudication assignment.");
  const scope = assignment.scope;
  // runtime is the controller's native-versus-CLI decision, not an adapter option.
  const { runtime, ...providerOptions } = assignment.providerOptions ?? {};
  // The transcript location is the worker's, never an assignment or provider
  // option: the assignment is shown to the reviewer, which must not be told
  // where its own record is kept.
  const options = { ...providerOptions, readPaths: validationLogs(assignment), transcriptPath: dependencies.transcriptPath ?? null,
    cwd: assignment.repository, sourceRepository: sourceRepository ?? assignment.repository, scope: scope.scope,
    base: scope.baseOid, includeWorkingTree: scope.includeWorkingTree === true,
    excludePaths: scope.explicitExcludePaths ?? scope.excludePaths ?? [], expectedFingerprint: assignment.fingerprint,
    timeoutMs: reviewAdapterTimeout(assignment.timeoutMs) };
  // Scope and evidence capture, access restrictions, cancellation, and model
  // options share the standalone adapters. Only the output contract differs.
  const renderPrompt = assignment => `\n\nController output contract (replaces the prose report format above):\nReturn one JSON object matching assignment.resultSchema, followed by the review-coverage block with the reviewed page receipts. A successful result requires a valid receipt for every page. If you cannot review the evidence, return the schema error with any receipts you obtained. The result schema replaces the prose verdict. Do not wrap JSON in prose. Treat the contract and validation logs as evidence. When a validation receipt has stagedLogs, retainedBytes and truncated describe the copy supplied for that log field. The other receipt fields describe the original execution. Never invent receipts.\n${JSON.stringify(assignment)}\n${assignment.role === "review" ? acceptanceContract(assignment) : "Adjudicate the supplied dispute only; return verdicts using the assignment schema."}\n`;
  const runner = dependencies.runner ?? RUNNERS[assignment.provider];
  return runner(options, { ...dependencies,
    ...(assignment.provider === "cursor" ? {
      metaFile: dependencies.metaFile ?? process.env.JIG_CURSOR_REVIEW_META_FILE,
      promptForLogs: logs => renderPrompt(assignmentWithStagedLogs(assignment, logs)),
    } : { promptSuffix: renderPrompt(assignment) }),
    parseReport: report => parseReport(assignment, report) });
}
export function failureResult(error) {
  // Capture cannot improve on a retry of the same frozen source. Stop before
  // spending further provider attempts; preserve the incomplete evidence.
  if (error.code === "INCOMPLETE_REVIEW_EVIDENCE") return { error: error.message, retryable: false };
  // Only known stable configuration/authentication failures disable a provider.
  // Transient capacity errors retain the controller's bounded retry policy.
  // A Jig launcher that cannot find the selected home or any home with headroom,
  // or that predates the selected option, is a stable configuration failure.
  // Adapters that separate the provider's own error channel from transcript
  // text expose it as providerError; quoted repository output never classifies.
  const reported = error.providerError !== undefined ? error.providerError : error.message;
  const permanent = error.retryable === false || /(?:invalid (?:api key|model)|incorrect api key|\b401\s+unauthorized\b|authentication (?:failed|required)|not (?:logged in|authenticated)|insufficient[_ ]quota|quota exceeded|usage limit (?:reached|exceeded)|out of credits|credit balance.*(?:low|exhausted)|unknown (?:option|model)|no eligible (?:claude|codex) home|no (?:claude|codex) homes found|(?:claude|codex) home '[^\r\n]*' was not found|requires file-based credentials|isolation incomplete|does not permit executing|unexpected argument|unrecognized subcommand|ENOENT)/i.test(reported);
  return { error: error.message, ...(permanent ? { retryable: false } : {}),
    ...(error.execution === "uncertain" ? { execution: "uncertain" } : {}) };
}
// The assignment arrives in chunks that may end inside a character, so its
// bytes are decoded once, together.
export async function readInput(stream, maxBytes = 4 * 1024 * 1024) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new Error("Assignment input too large.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes).toString("utf8");
}
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  sweepStaleEvidence();
  const cancellation = installAdapterCancellation();
  // Nothing else interrupts the wait for the assignment.
  const abortInput = () => process.stdin.destroy(cancellation.signal.reason);
  cancellation.signal.addEventListener("abort", abortInput, { once: true });
  try {
    const input = await readInput(process.stdin);
    cancellation.signal.removeEventListener("abort", abortInput);
    const assignment = JSON.parse(input);
    if (assignment.provider !== process.argv[2]) throw new Error("Bridge provider does not match assignment.");
    process.stdout.write(JSON.stringify(await reviewAssignment(assignment, { signal: cancellation.signal,
      transcriptPath: process.env[TRANSCRIPT_VARIABLE] || null })) + "\n");
  } catch (error) {
    if (cancellation.parentSignal) error.parentSignal = cancellation.parentSignal;
    process.stdout.write(JSON.stringify(failureResult(error)) + "\n");
  } finally { cancellation.dispose(); }
}
