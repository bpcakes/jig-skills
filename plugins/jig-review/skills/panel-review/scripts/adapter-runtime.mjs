import { realpathSync } from "node:fs";
import { DEFAULT_ADAPTER_TIMEOUT_MS, parseScopedArgs } from "./git-runtime.mjs";
import { sweepStaleEvidence } from "./review-evidence.mjs";
import { captureFingerprint } from "./scope-fingerprint.mjs";
import { installSignalCancellation, runCliMain } from "./signal-cancellation.mjs";

const MAX_FINAL_FINGERPRINT_RESERVE_MS = 5 * 60 * 1000;
const MAX_FINGERPRINT_TIMEOUT_MS = 5 * 60 * 1000;

function assertCompleteFingerprint(fingerprint) {
  if (fingerprint.complete !== true) {
    const issues = fingerprint.issues?.length ? JSON.stringify(fingerprint.issues) : "capture did not establish complete evidence";
    throw Object.assign(new Error(`CAPTURE_INCOMPLETE: ${issues}. Workflow stopped; no partial-review fallback is permitted.`), { code: "CAPTURE_INCOMPLETE" });
  }
}
function assertScopeMatchesFingerprint(scope, fingerprint) {
  assertCompleteFingerprint(fingerprint);
  const fields = ["scope", "headOid", "baseOid", "mergeBaseOid"];
  if (realpathSync(scope.repoRoot) !== realpathSync(fingerprint.repoRoot)
      || fields.some(field => scope[field] !== fingerprint[field])
      || Boolean(scope.includeWorkingTree) !== Boolean(fingerprint.includeWorkingTree)
      || JSON.stringify(scope.excludePaths ?? []) !== JSON.stringify(fingerprint.excludePaths ?? [])) {
    throw Object.assign(new Error("Review evidence scope does not match the pinned fingerprint."), { scopeChanged: true });
  }
  if (scope.scope === "branch" && !scope.includeWorkingTree && fingerprint.checkoutClean !== true) {
    throw new Error(
      "Branch scope requires a clean checkout so repository tools match the pinned HEAD. Clean the checkout or use --include-working-tree to review branch and local changes together.",
    );
  }
}

function adapterTimeoutError(message = "adapter exceeded its overall deadline") {
  return Object.assign(new Error(message), { timedOut: true });
}

function assertSupportedAdapterPlatform() {
  if (process.platform === "win32") {
    throw new Error(
      "Native Windows is not supported because descendant process termination cannot be guaranteed; run the adapter in WSL.",
    );
  }
}

function remainingAdapterTime(deadlineAt) {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) throw adapterTimeoutError();
  return remaining;
}

function providerTimeout(deadlineAt, totalTimeoutMs) {
  const reserve = Math.min(
    MAX_FINAL_FINGERPRINT_RESERVE_MS,
    Math.max(100, Math.floor(totalTimeoutMs * 0.2)),
  );
  const remaining = remainingAdapterTime(deadlineAt) - reserve;
  if (remaining <= 0) {
    throw adapterTimeoutError("adapter deadline left no time for the provider and final scope verification");
  }
  return remaining;
}

// Signals cancel the adapter through the returned abort signal; the caller
// re-raises the first one after the provider group has stopped.
function installAdapterCancellation(options = {}) {
  return installSignalCancellation({ subject: "adapter", ...options });
}

async function verifyScopeFingerprint(
  options,
  expectedFingerprint,
  deadlineAt,
  signal = null,
) {
  const result = await captureFingerprint({
    cwd: options.cwd,
    scope: options.scope,
    base: options.base,
    includeWorkingTree: options.includeWorkingTree,
    excludePaths: options.excludePaths,
    timeoutMs: Math.min(
      MAX_FINGERPRINT_TIMEOUT_MS,
      remainingAdapterTime(deadlineAt),
    ),
    signal,
  });
  assertCompleteFingerprint(result);
  if (expectedFingerprint && result.fingerprint !== expectedFingerprint) {
    throw Object.assign(
      new Error(
        `review scope fingerprint changed: expected ${expectedFingerprint}, got ${result.fingerprint}`,
      ),
      { scopeChanged: true },
    );
  }
  return result;
}

function runAdapterCli(metaUrl, name, parseArgs, runReview) {
  runCliMain(metaUrl, {
    subject: "adapter",
    before: sweepStaleEvidence,
    formatError: (error) => `${name} ${error.timedOut ? "timed out" : "failed"}: ${error.message}`,
    run: (signal) => runReview(parseArgs(process.argv.slice(2)), { signal }),
  });
}

export {
  DEFAULT_ADAPTER_TIMEOUT_MS,
  assertCompleteFingerprint,
  assertScopeMatchesFingerprint,
  adapterTimeoutError,
  assertSupportedAdapterPlatform,
  installAdapterCancellation,
  parseScopedArgs,
  providerTimeout,
  remainingAdapterTime,
  runAdapterCli,
  verifyScopeFingerprint,
};
