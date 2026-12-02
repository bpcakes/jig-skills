#!/usr/bin/env node

import { readBrief } from "./review-brief.mjs";

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { normalizeClaudeConfigDir } from "./claude-config.mjs";
import { requireCompleteCapture, ReviewEvidence, reviewResult } from "./review-evidence.mjs";
import { normalizeExcludePaths } from "./review-exclusions.mjs";
import { gitEnvironment } from "./git-environment.mjs";
import { childEnvironment, normalizeLauncher, resolveProviderLaunch } from "./provider-launch.mjs";
import { channelEnvironment, verifiedReadOnlyChannel } from "./orchestration-channel.mjs";

import {
  buildReviewPrompt,
  collectReviewContext,
  resolveScope,
  runCommand,
} from "./review-context.mjs";
import {
  assertSupportedAdapterPlatform,
  assertScopeMatchesFingerprint,
  installAdapterCancellation,
  providerTimeout,
  verifyScopeFingerprint,
} from "./adapter-runtime.mjs";

const VALID_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const VALID_FILE_ACCESS = new Set(["restricted", "host"]);
const DEFAULT_TIMEOUT_MS = 28 * 60 * 1000;
const MAX_CLAUDE_OUTPUT_BYTES = 4 * 1024 * 1024;
// Environment credentials Claude Code prefers over a config directory's stored
// login. When a home is selected explicitly, by launcher or --config-dir, they
// would authenticate and charge a different account, so they are removed.
const CREDENTIAL_VARIABLES = Object.freeze(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]);

function normalizeFileAccess(value = "restricted") {
  const normalized = String(value).trim().toLowerCase();
  if (!VALID_FILE_ACCESS.has(normalized)) {
    throw new Error(`Unsupported file access "${normalized}". Use restricted or host.`);
  }
  return normalized;
}

function parseArgs(argv) {
  const options = {
    cwd: process.cwd(),
    scope: null,
    base: null,
    includeWorkingTree: false,
    model: "opus",
    effort: null,
    fileAccess: "restricted",
    configDir: null,
    launcher: "none",
    expectedFingerprint: null,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    excludePaths: [],
  };
  const supported = new Set([
    "--cwd",
    "--scope",
    "--base",
    "--include-working-tree",
    "--model",
    "--effort",
    "--file-access",
    "--config-dir",
    "--launcher",
    "--task-brief",
    "--task-brief-hash",
    "--expected-fingerprint",
    "--timeout-ms",
    "--exclude-path",
  ]);
  const seen = new Set();

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!supported.has(argument)) throw new Error(`Unsupported argument: ${argument}`);
    if (seen.has(argument) && argument !== "--exclude-path") {
      throw new Error(`Duplicate argument: ${argument}`);
    }
    seen.add(argument);
    if (argument === "--include-working-tree") {
      options.includeWorkingTree = true;
      continue;
    }
    const value = argv[index + 1];
    if (value == null || value === "") throw new Error(`Missing value for ${argument}`);
    index += 1;
    if (argument === "--task-brief") {
      options.taskBrief = value;
    } else if (argument === "--task-brief-hash") {
      options.taskBriefHash = value;
    } else if (argument === "--exclude-path") {
      options.excludePaths.push(value);
    } else if (argument === "--timeout-ms") {
      options.timeoutMs = Number(value);
      if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1) {
        throw new Error("--timeout-ms must be a positive integer.");
      }
    } else if (argument === "--expected-fingerprint") {
      options.expectedFingerprint = value;
    } else if (argument === "--file-access") {
      options.fileAccess = value;
    } else if (argument === "--config-dir") {
      options.configDir = value;
    } else {
      options[argument.slice(2)] = value;
    }
  }

  if (!options.scope) throw new Error("Missing required --scope.");
  if (!new Set(["working-tree", "branch"]).has(options.scope)) {
    throw new Error("--scope must be working-tree or branch.");
  }
  if (options.scope === "branch" && !options.base) {
    throw new Error("Branch scope requires --base.");
  }
  if (options.scope === "working-tree" && options.base) {
    throw new Error("Working-tree scope does not accept --base.");
  }
  if (options.includeWorkingTree && options.scope !== "branch") {
    throw new Error("--include-working-tree requires branch scope.");
  }
  if (!options.expectedFingerprint) {
    throw new Error("Missing required --expected-fingerprint.");
  }
  if (!/^[0-9a-f]{64}$/i.test(options.expectedFingerprint)) {
    throw new Error("--expected-fingerprint must be a 64-character hexadecimal SHA-256 value.");
  }
  options.expectedFingerprint = options.expectedFingerprint.toLowerCase();
  options.excludePaths = normalizeExcludePaths(options.excludePaths);
  options.fileAccess = normalizeFileAccess(options.fileAccess);
  options.configDir = normalizeClaudeConfigDir(options.configDir, "--config-dir");
  options.launcher = normalizeLauncher(options.launcher, "--launcher");
  assertLauncherSelection(options);
  options.model = String(options.model).trim();
  if (!options.model) throw new Error("--model must not be blank.");
  if (options.effort) {
    options.effort = String(options.effort).trim().toLowerCase();
    if (!VALID_EFFORTS.has(options.effort)) {
      throw new Error(
        `Unsupported effort "${options.effort}". Use low, medium, high, xhigh, or max.`,
      );
    }
  }
  return options;
}

// A Jig launcher sets CLAUDE_CONFIG_DIR itself, so an explicit directory would be
// silently overridden; reject the ambiguous combination instead.
function assertLauncherSelection(options) {
  if (options.launcher !== "none" && options.configDir != null) {
    throw new Error("--config-dir cannot be combined with --launcher; select the Claude home through the launcher.");
  }
}

function buildClaudeArgs(options, evidenceDirectory = null) {
  const fileAccess = normalizeFileAccess(options.fileAccess);
  const args = [
    "-p",
    "--safe-mode",
    "--no-session-persistence",
    "--disable-slash-commands",
    "--no-chrome",
    "--output-format",
    "json",
    "--permission-mode",
    "dontAsk",
    "--tools",
    options.orchestrationChannel ? "Read,Glob,Grep,Bash" : "Read,Glob,Grep",
    "--allowedTools",
    "Read",
    "--allowedTools",
    "Glob",
    "--allowedTools",
    "Grep",
  ];
  if (options.orchestrationChannel) args.push(
    "--allowedTools", "Bash(/usr/bin/python3 -B /opt/orchestration/communicate.py)",
    "--allowedTools", "Bash(/usr/bin/python3 -B /opt/orchestration/communicate.py *)",
  );
  if (fileAccess === "restricted") args.push("--restricted");
  if (evidenceDirectory) args.push("--add-dir", evidenceDirectory);
  args.push("--model", options.model);
  if (options.effort) args.push("--effort", options.effort);
  return args;
}

function parseClaudeResult(stdout) {
  const text = stdout.toString("utf8").trim();
  if (!text) throw new Error("Claude returned no output.");
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    for (const line of text.split(/\r?\n/).reverse()) {
      try {
        const candidate = JSON.parse(line);
        if (candidate && typeof candidate === "object"
          && (candidate.is_error === true
            || (typeof candidate.result === "string" && candidate.result.trim()))) {
          payload = candidate;
          break;
        }
      } catch {
        // Continue looking for terminal JSON.
      }
    }
  }
  if (!payload || typeof payload !== "object") {
    throw new Error("Claude returned malformed JSON output.");
  }
  if (payload.is_error === true) {
    // Claude's own structured error channel; the bridge classifies it directly.
    const message = typeof payload.result === "string" ? payload.result : "Claude reported an error.";
    throw Object.assign(new Error(message), { providerError: message });
  }
  if (typeof payload.result !== "string" || !payload.result.trim()) {
    throw new Error("Claude output did not contain a final review result.");
  }
  return payload.result.trim();
}

async function runClaudeReview(options, dependencies = {}) {
  assertSupportedAdapterPlatform();
  if (!options.expectedFingerprint) {
    throw new Error("Claude review requires an expected scope fingerprint.");
  }
  options = {
    ...options,
    expectedFingerprint: options.expectedFingerprint.toLowerCase(),
    fileAccess: normalizeFileAccess(options.fileAccess),
    configDir: normalizeClaudeConfigDir(options.configDir, "--config-dir"),
    launcher: normalizeLauncher(options.launcher, "--launcher"),
  };
  assertLauncherSelection(options);
  if (Boolean(options.taskBrief) !== Boolean(options.taskBriefHash)) throw new Error("--task-brief and --task-brief-hash must be supplied together.");
  const taskBrief = readBrief(options.taskBrief, options.taskBriefHash);
  const deadlineAt = Date.now() + options.timeoutMs;
  const signal = dependencies.signal ?? null;
  const initialFingerprint = await verifyScopeFingerprint(
    options,
    options.expectedFingerprint,
    deadlineAt,
    signal,
  );
  const scope = await resolveScope(options, { deadlineAt, signal });
  assertScopeMatchesFingerprint(scope, initialFingerprint);
  options.orchestrationChannel = await verifiedReadOnlyChannel(scope.repoRoot, { deadlineAt, signal });
  const evidence = new ReviewEvidence({ deadlineAt, signal, requireReceipts: true });
  try {
    const context = await collectReviewContext(scope, { deadlineAt, signal, evidence, fingerprint: initialFingerprint });
    if (dependencies.parseReport) requireCompleteCapture(context);
    const prompt = buildReviewPrompt(scope, context, { taskBrief, orchestrationChannel: options.orchestrationChannel,
      orchestrationTask: process.env.ORCHESTRATION_TASK }) + (dependencies.promptSuffix ?? "");
    const claudeBin = dependencies.claudeBin ?? process.env.JIG_CLAUDE_BIN ?? "claude";
    const allocateProviderTimeout = dependencies.providerTimeout ?? providerTimeout;
    const launch = resolveProviderLaunch({
      provider: "claude",
      launcher: options.launcher,
      executable: claudeBin,
      args: buildClaudeArgs(options, context.evidence ? evidence.directory : null),
      inherited: process.env,
      jigBin: dependencies.jigBin ?? null,
    });
    const result = await runCommand(launch.command, launch.args, {
      cwd: scope.repoRoot,
      input: prompt,
      providerExecution: true,
      timeoutMs: allocateProviderTimeout(deadlineAt, options.timeoutMs),
      maxBuffer: MAX_CLAUDE_OUTPUT_BYTES,
      signal,
      env: gitEnvironment(childEnvironment(process.env, {
        ...channelEnvironment(options.orchestrationChannel),
        ...(launch.launcher !== "none" && (dependencies.claudeBin || process.env.JIG_CLAUDE_BIN) ? { JIG_CLAUDE_BIN: claudeBin } : {}),
        ...(options.configDir == null ? {} : { CLAUDE_CONFIG_DIR: options.configDir }),
        ...(options.launcher !== "none" || options.configDir != null
          // Inherited credentials or provider routing must not bypass the selected subscription.
          ? {
            ...Object.fromEntries(CREDENTIAL_VARIABLES.map((name) => [name, null])),
            ANTHROPIC_BASE_URL: null,
            CLAUDE_CODE_USE_BEDROCK: null,
            CLAUDE_CODE_USE_VERTEX: null,
            CLAUDE_CODE_USE_FOUNDRY: null,
          }
          : {}),
      }, "claude")),
    });
    await verifyScopeFingerprint(options, initialFingerprint.fingerprint, deadlineAt, signal);
    const report = parseClaudeResult(result.stdout);
    return reviewResult(evidence.assessReport(report, context), dependencies.parseReport);
  } finally {
    evidence.cleanup();
  }
}

async function main() {
  const cancellation = installAdapterCancellation();
  try {
    const report = await runClaudeReview(
      parseArgs(process.argv.slice(2)),
      { signal: cancellation.signal },
    );
    process.stdout.write(`${report}\n`);
  } catch (error) {
    if (cancellation.parentSignal && !error.parentSignal) {
      error.parentSignal = cancellation.parentSignal;
    }
    throw error;
  } finally {
    cancellation.dispose();
  }
}

const isMain = process.argv[1]
  && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  main().catch((error) => {
    if (error.parentSignal) {
      process.kill(process.pid, error.parentSignal);
      return;
    }
    const prefix = error.timedOut ? "claude-review timed out" : "claude-review failed";
    process.stderr.write(`${prefix}: ${error.message}\n`);
    process.exitCode = error.timedOut ? 124 : 1;
  });
}

export {
  CREDENTIAL_VARIABLES,
  buildClaudeArgs,
  buildReviewPrompt,
  collectReviewContext,
  parseArgs,
  parseClaudeResult,
  resolveScope,
  runClaudeReview,
};
