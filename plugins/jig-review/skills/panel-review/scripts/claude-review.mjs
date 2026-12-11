#!/usr/bin/env node

import { readBrief } from "./review-brief.mjs";

import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { ReviewEvidence } from "./review-evidence.mjs";
import { gitEnvironment } from "./git-environment.mjs";
import { isWithin, tailBuffer } from "./git-runtime.mjs";
import { childEnvironment, resolveProviderLaunch } from "./provider-launch.mjs";
import { verifiedReadOnlyChannel } from "./orchestration-channel.mjs";
import { resolveClaudeOptions } from "./review-options.mjs";
import { openTranscript } from "./review-transcript.mjs";

import {
  buildReviewPrompt,
  collectReviewContext,
  resolveScope,
  runCommand,
} from "./review-context.mjs";
import {
  assertSupportedAdapterPlatform,
  assertScopeMatchesFingerprint,
  parseScopedArgs,
  providerTimeout,
  runAdapterCli,
  verifyScopeFingerprint,
} from "./adapter-runtime.mjs";

const MAX_CLAUDE_OUTPUT_BYTES = 4 * 1024 * 1024;
// A run's error log may hold stack traces; the failure message keeps its start.
const MAX_ERROR_LOG_CHARACTERS = 4 * 1024;
// Environment credentials Claude Code prefers over a config directory's stored
// login. When a home is selected explicitly, by launcher or --config-dir, they
// would authenticate and charge a different account, so they are removed.
const CREDENTIAL_VARIABLES = Object.freeze(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]);

function parseArgs(argv) {
  return parseScopedArgs(argv, {
    defaults: { model: "opus", effort: null, fileAccess: "restricted", configDir: null, launcher: "none" },
    extraFlags: {
      "--model": "model",
      "--effort": "effort",
      "--file-access": "fileAccess",
      "--config-dir": "configDir",
      "--launcher": "launcher",
    },
    finalize: (options) => ({ ...options, ...resolveClaudeOptions(options, "--") }),
  });
}

// The directories that hold the files an assignment grants beyond the
// repository, such as its validation logs. Restricted mode confines the file
// tools to the working directory and added directories, and takes directories,
// not files. One inside the repository is already readable and is not repeated.
// A grant covers only the file's own directory, the validation job that wrote
// it: that directory must be a real one, not a link that would carry the grant
// elsewhere, and the named file, when it exists, a regular file.
function grantedReadDirectories(readPaths, repoRoot) {
  const root = resolved(repoRoot);
  const directories = new Set();
  for (const file of Array.isArray(readPaths) ? readPaths : []) {
    if (typeof file !== "string" || !path.isAbsolute(file) || /[\0\r\n]/.test(file)) continue;
    const job = path.dirname(path.resolve(file));
    try {
      if (!lstatSync(job).isDirectory() || !regularOrAbsent(path.resolve(file))) continue;
    } catch {
      // A log whose directory does not exist grants nothing.
      continue;
    }
    const directory = resolved(job);
    if (!isWithin(directory, root)) directories.add(directory);
  }
  return [...directories];
}

function regularOrAbsent(file) {
  try {
    return lstatSync(file).isFile();
  } catch (error) {
    if (error.code === "ENOENT") return true;
    throw error;
  }
}

function resolved(directory) {
  try {
    return realpathSync(directory);
  } catch {
    return path.resolve(directory);
  }
}

// With a transcript, Claude streams every message, tool call, and tool result
// as one JSON event per line and ends with the same result object the single
// "json" format prints; print mode requires --verbose for that stream.
function buildClaudeArgs(options, evidenceDirectory = null, { readDirectories = [], stream = false } = {}) {
  const { model, fileAccess } = resolveClaudeOptions({ model: options.model, fileAccess: options.fileAccess }, "--");
  const args = [
    "-p",
    "--safe-mode",
    "--no-session-persistence",
    "--disable-slash-commands",
    "--no-chrome",
    "--output-format",
    ...(stream ? ["stream-json", "--verbose"] : ["json"]),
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
  for (const directory of readDirectories) args.push("--add-dir", directory);
  args.push("--model", model);
  if (options.effort) args.push("--effort", options.effort);
  return args;
}

// In a stream only the terminal event of type "result" is the outcome; earlier
// events quote repository content and tool output and never stand in for it.
function parseClaudeResult(stdout, { stream = false } = {}) {
  const text = stdout.toString("utf8").trim();
  if (!text) throw new Error("Claude returned no output.");
  let payload;
  try {
    if (stream) throw new Error("A stream is read line by line.");
    payload = JSON.parse(text);
  } catch {
    for (const line of text.split(/\r?\n/).reverse()) {
      try {
        const candidate = JSON.parse(line);
        if (candidate && typeof candidate === "object" && (stream ? candidate.type === "result"
          : candidate.is_error === true || (typeof candidate.result === "string" && candidate.result.trim()))) {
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
    // `result` is Claude's own statement of the failure, and the only text the
    // bridge classifies. A run that ended without one lists `errors` instead:
    // what that run logged, where a missing file or an unknown option is
    // something the reviewer met, not why the provider failed. Those lines
    // explain the failure and classify nothing. An error result that says
    // nothing at all is not a provider message.
    const stated = typeof payload.result === "string" && payload.result.trim() ? payload.result : "";
    const logged = (Array.isArray(payload.errors) ? payload.errors : [])
      .filter((entry) => typeof entry === "string" && entry.trim()).join("\n");
    if (!stated && !logged) throw new Error("Claude reported an error.");
    const log = logged.length > MAX_ERROR_LOG_CHARACTERS
      ? `${logged.slice(0, MAX_ERROR_LOG_CHARACTERS)}\n[error log truncated]`
      : logged;
    throw Object.assign(new Error([stated, log].filter(Boolean).join("\n")), { providerError: stated });
  }
  if (typeof payload.result !== "string" || !payload.result.trim()) {
    throw new Error("Claude output did not contain a final review result.");
  }
  return payload.result.trim();
}

// A failed `claude -p --output-format json` run still prints its result object
// and exits non-zero: the explanation is that result's text, while stderr holds
// at most a terse tag. Claude's own statement there classifies the failure.
// Without one the command failure classifies, stderr included, exactly as it
// does when the result says nothing; logged errors only add to the message.
// A stream ends with that result event, so a streamed failure is read from the
// tail the adapter kept, never from the command's buffer, which holds the start.
function claudeFailure(error, { stdout = error.stdout, stream = false } = {}) {
  if (error.exitCode == null || !stdout?.length) return error;
  let result;
  try {
    parseClaudeResult(stdout, { stream });
  } catch (failure) {
    result = failure;
  }
  if (typeof result?.providerError !== "string") return error;
  const detail = error.stderr ? `\nclaude stderr: ${error.stderr}` : "";
  return Object.assign(new Error(`claude exited with ${error.exitCode}: ${result.message}${detail}`),
    { exitCode: error.exitCode, stderr: error.stderr, providerError: result.providerError || error.message });
}

async function runClaudeReview(options, dependencies = {}) {
  assertSupportedAdapterPlatform();
  if (!options.expectedFingerprint) {
    throw new Error("Claude review requires an expected scope fingerprint.");
  }
  options = {
    ...options,
    expectedFingerprint: options.expectedFingerprint.toLowerCase(),
    ...resolveClaudeOptions(options, "--", { allowEmptyEffort: true }),
  };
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
  const evidence = new ReviewEvidence({ deadlineAt, signal });
  let transcript = null;
  try {
    const context = await collectReviewContext(scope, { deadlineAt, signal, evidence });
    if (dependencies.parseReport) evidence.requireComplete(context);
    const prompt = buildReviewPrompt(scope, context, { taskBrief, orchestrationChannel: options.orchestrationChannel,
      orchestrationTask: process.env.ORCHESTRATION_TASK }) + (dependencies.promptSuffix ?? "");
    transcript = openTranscript(options.transcriptPath, { provider: "claude", kind: "event-stream" });
    const stream = Boolean(transcript);
    // The stream repeats every file the reviewer reads, so only its tail, which
    // holds the terminal result event, is kept in memory.
    let tail = Buffer.alloc(0);
    const claudeBin = dependencies.claudeBin ?? process.env.JIG_CLAUDE_BIN ?? "claude";
    const allocateProviderTimeout = dependencies.providerTimeout ?? providerTimeout;
    const launch = resolveProviderLaunch({
      provider: "claude",
      launcher: options.launcher,
      executable: claudeBin,
      args: buildClaudeArgs(options, context.evidence ? evidence.directory : null,
        { readDirectories: grantedReadDirectories(options.readPaths, scope.repoRoot), stream }),
      inherited: process.env,
      jigBin: dependencies.jigBin ?? null,
    });
    const result = await runCommand(launch.command, launch.args, {
      cwd: scope.repoRoot,
      input: prompt,
      timeoutMs: allocateProviderTimeout(deadlineAt, options.timeoutMs),
      maxBuffer: MAX_CLAUDE_OUTPUT_BYTES,
      ...(stream ? {
        overflow: "truncate",
        onStdout: (chunk) => {
          transcript.write(chunk);
          tail = tailBuffer(tail, chunk, MAX_CLAUDE_OUTPUT_BYTES);
        },
      } : {}),
      signal,
      env: gitEnvironment(childEnvironment(process.env, {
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
      })),
    }).catch((error) => { throw claudeFailure(error, stream ? { stdout: tail, stream } : {}); });
    await verifyScopeFingerprint(options, initialFingerprint.fingerprint, deadlineAt, signal);
    const report = parseClaudeResult(stream ? tail : result.stdout, { stream });
    return dependencies.parseReport ? dependencies.parseReport(evidence.structuredReport(report, context)) : evidence.annotateReport(report, context);
  } finally {
    transcript?.close();
    evidence.cleanup();
  }
}

runAdapterCli(import.meta.url, "claude-review", parseArgs, runClaudeReview);

export {
  CREDENTIAL_VARIABLES,
  buildClaudeArgs,
  claudeFailure,
  buildReviewPrompt,
  grantedReadDirectories,
  collectReviewContext,
  parseArgs,
  parseClaudeResult,
  resolveScope,
  runClaudeReview,
};
