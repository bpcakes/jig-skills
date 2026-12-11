#!/usr/bin/env node

import { pinReviewFile, readPinnedFile } from "./review-input.mjs";
import { MAX_BRIEF_BYTES, parseBriefBytes } from "./review-brief.mjs";

import {
  closeSync,
  mkdtempSync,
  openSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import os from "node:os";
import { reportBody, requireCompleteCapture, ReviewEvidence, reviewResult } from "./review-evidence.mjs";
import { gitEnvironment } from "./git-environment.mjs";
import { assertIndependentWorkspace, prepareCursorSession, resolveCursorPolicy } from "./cursor-session.mjs";

import { restrictedCursorCommand } from "./cursor-sandbox.mjs";
import { pinValidationLogs, stageValidationLogs } from "./cursor-validation-logs.mjs";
import { resolveCursorExecutable } from "./provider-launch.mjs";
import { resolveCursorOptions } from "./review-options.mjs";
import {
  buildReviewPrompt,
  collectReviewContext,
  runCommand,
} from "./review-context.mjs";
import {
  filePromptInstruction,
  parseScopedArgs,
  runAdapterCli,
  withAdapterResources,
} from "./adapter-runtime.mjs";

const MAX_CURSOR_OUTPUT_BYTES = 4 * 1024 * 1024;

function parseArgs(argv) {
  return parseScopedArgs(argv, {
    extraFlags: { "--model": "model", "--effort": "effort", "--speed": "speed", "--file-access": "fileAccess", "--meta-file": "metaFile" },
    finalize: (options) => {
      if (options.fileAccess !== undefined && !["restricted", "host"].includes(options.fileAccess)) {
        throw new Error("--file-access must be restricted or host.");
      }
      if (options.metaFile) options.metaFile = path.resolve(options.metaFile);
      return { ...options, ...resolveCursorOptions(options, "--") };
    },
  });
}

function buildCursorArgs(options, scope, promptDirectory, promptPath, sandboxMode = "enabled") {
  return [
    "--print",
    "--mode",
    "ask",
    "--sandbox",
    sandboxMode,
    "--trust",
    "--workspace",
    promptDirectory,
    "--add-dir",
    promptDirectory,
    "--model",
    options.model ?? resolveCursorOptions(options, "--").model,
    "--output-format",
    "stream-json",
    filePromptInstruction(promptPath),
  ];
}

// stream-json includes tool outputs as well as the final answer. Bound a
// single event and the report separately, without retaining the transcript.
class CursorTranscript {
  chunks = [];
  bytes = 0;
  model = null;
  terminal = null;
  firstAnswerText = null;
  lastAnswerText = null;
  permissionMode = null;

  constructor(onResult, parseReport) {
    this.onResult = onResult;
    this.parseReport = parseReport;
  }

  selectReport(report) {
    const body = reportBody(report);
    if (!this.lastAnswerText || !body.endsWith(this.lastAnswerText)) return report;
    if (this.parseReport && this.lastAnswerText !== this.firstAnswerText) {
      // A standalone schema-valid final message can follow progress without
      // an intervening tool call. Always retain the terminal receipt footer.
      try {
        this.parseReport(this.lastAnswerText);
        return report.slice(body.length - this.lastAnswerText.length);
      } catch { /* The structured answer may span multiple assistant events. */ }
    }
    const start = body.indexOf(this.firstAnswerText);
    return start > 0 && start === body.lastIndexOf(this.firstAnswerText) ? report.slice(start) : report;
  }

  write(chunk) {
    let start = 0;
    while (start < chunk.length) {
      const nl = chunk.indexOf(10, start);
      const end = nl < 0 ? chunk.length : nl;
      this.bytes += end - start;
      if (this.bytes > 32 * 1024 * 1024) throw new Error("Cursor stream event exceeds the size limit.");
      this.chunks.push(chunk.subarray(start, end));
      if (nl < 0) return;
      this.consume();
      start = nl + 1;
    }
  }

  consume() {
    const line = Buffer.concat(this.chunks, this.bytes).toString("utf8").trim();
    this.chunks = [];
    this.bytes = 0;
    if (!line) return;
    let event;
    try { event = JSON.parse(line); } catch { throw new Error("Cursor returned an invalid stream-json event."); }
    if (event.type === "system" && event.subtype === "init") {
      if (this.model !== null || this.terminal || typeof event.model !== "string" || !event.model.trim()
          || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(event.model) || event.model.length > 256) {
        throw new Error("Cursor returned invalid model metadata.");
      }
      this.model = event.model;
      if (typeof event.permissionMode === "string" && /^[a-zA-Z_-]{1,50}$/.test(event.permissionMode)) {
        this.permissionMode = event.permissionMode;
      }
    }
    // The terminal result can prefix the answer with progress from before a
    // tool call. The answer itself can span several assistant events.
    if (event.type === "tool_call") {
      this.firstAnswerText = null;
      this.lastAnswerText = null;
    }
    if (event.type === "assistant" && Array.isArray(event.message?.content)) {
      const answer = event.message.content.filter(block => block?.type === "text" && typeof block.text === "string")
        .map(block => block.text).join("").trim();
      const body = Buffer.byteLength(answer) <= MAX_CURSOR_OUTPUT_BYTES ? reportBody(answer) : "";
      if (body) {
        this.firstAnswerText ??= body;
        this.lastAnswerText = body;
      }
    }
    if (event.type === "result") {
      if (this.terminal) throw new Error("Cursor returned a duplicate terminal result.");
      if (typeof event.result === "string" && Buffer.byteLength(event.result) > MAX_CURSOR_OUTPUT_BYTES) {
        throw new Error("Cursor result exceeds the size limit.");
      }
      const report = typeof event.result === "string" ? event.result.trim() : "";
      // A terminal result can arrive while the CLI is still saving its session.
      // Keep that outcome until the process settles, including an unusable answer.
      this.terminal = {
        success: event.subtype === "success" && event.is_error !== true,
        report: this.selectReport(report),
      };
      this.onResult?.(this.terminal.report);
    }
  }

  finish() {
    this.consume();
    if (!this.terminal || !this.model) throw new Error("Cursor returned no review output or reported model.");
    if (!this.terminal.success || !this.terminal.report) throw new Error("Cursor returned an unsuccessful or empty result.");
    return { report: this.terminal.report, model: this.model };
  }
}

function parseCursorResult(stdout) {
  const transcript = new CursorTranscript();
  transcript.write(stdout);
  return transcript.finish();
}

function metaDestination(file, repository) {
  if (!file) return path.join(mkdtempSync(path.join(os.tmpdir(), "jig-cursor-report-")), "meta.json");
  const parent = realpathSync(path.dirname(path.resolve(file)));
  const repo = realpathSync(repository);
  if (parent === repo || parent.startsWith(repo + path.sep)) throw new Error("Write Cursor review metadata outside the reviewed checkout.");
  return path.join(parent, path.basename(file));
}

async function runCursorReview(options, dependencies = {}) {
  return withAdapterResources({
    label: "Cursor",
    options,
    dependencies,
    createEvidence: (runtime, scope, opts) => {
      assertIndependentWorkspace(os.tmpdir(), scope.repoRoot);
      return new ReviewEvidence({ ...runtime, requireReceipts: true, isolatedWorkspace: true, omitEnvFiles: opts.fileAccess !== "host" });
    },
  }, async ({ options, scope, evidence, initialFingerprint, deadlineAt, signal, startTranscript, allocateProviderTimeout, verifyFinalScope }) => {
    const promptDirectory = evidence.directory;
    const promptPath = evidence.sourcePath("review-prompt.md");
    assertIndependentWorkspace(promptDirectory, options.sourceRepository ?? scope.repoRoot);
    const briefFile = options.taskBrief ? pinReviewFile(options.taskBrief) : null;
    const logFiles = pinValidationLogs(options.readPaths);
    const inputs = briefFile ? [...logFiles, briefFile] : logFiles;
    const policy = await resolveCursorPolicy(evidence.root, scope.repoRoot, {
      fileAccess: options.fileAccess, sourceRepository: options.sourceRepository,
      inputs: [...new Set(inputs.flatMap(file => [file.source, file.path]))],
      deadlineAt, signal,
    });
    const { settings, protectedFile } = policy;
    const taskBrief = briefFile ? parseBriefBytes(readPinnedFile(briefFile, MAX_BRIEF_BYTES), options.taskBriefHash) : null;
    const context = await collectReviewContext(scope, { deadlineAt, signal, evidence, protectedFile, fingerprint: initialFingerprint });
    if (dependencies.parseReport) requireCompleteCapture(context);
    const logs = stageValidationLogs(logFiles, promptDirectory);
    const suffix = dependencies.promptForLogs ? dependencies.promptForLogs(logs) : dependencies.promptSuffix;
    const prompt = buildReviewPrompt(scope, context, { taskBrief }) + (suffix ?? "");
    signal?.throwIfAborted();
    writeFileSync(promptPath, prompt, { encoding: "utf8", flag: "wx", mode: 0o600 });
    const cursor = resolveCursorExecutable(scope.repoRoot, process.env, {
      override: dependencies.cursorBin, sourceRepository: options.sourceRepository, fileAccess: options.fileAccess,
    });
    if (!cursor) throw new Error("ENOENT: Cursor executable unavailable.");
    const session = await prepareCursorSession(evidence.root, policy, cursor, { deadlineAt, signal });
    const restricted = options.fileAccess !== "host";
    const metaFile = dependencies.metaFile ?? metaDestination(options.metaFile, scope.repoRoot);
    const metaFd = openSync(metaFile, "wx", 0o600);
    const metadata = { provider: "Cursor", requestedModel: options.model ?? resolveCursorOptions(options, "--").model,
      approvalMode: settings.approvalMode, sandboxMode: settings.sandbox.mode, confinement: restricted ? "restricted" : "unconfined",
      policySource: restricted ? "OS filesystem sandbox and private CLI profile" : "borrowed CLI profile", status: "not reviewed", coverage: "none" };
    let record;
    const transcript = new CursorTranscript(report => record?.write(report), dependencies.parseReport);
    const reportHeader = () => `Cursor reviewer: ${metadata.confinement} | model: ${transcript.model ?? "unreported"} | approval: ${metadata.approvalMode} | sandbox: ${metadata.sandboxMode}`;
    try {
      const args = buildCursorArgs(options, scope, promptDirectory, promptPath, settings.sandbox.mode);
      const launch = restricted
        ? restrictedCursorCommand(cursor, args, { root: evidence.root, repository: scope.repoRoot, sourceRepository: options.sourceRepository, callerHome: process.env.HOME })
        : { command: cursor.executable, args };
      record = startTranscript("cursor", "final-output");
      await runCommand(
        launch.command, launch.args,
        {
          cwd: promptDirectory,
          env: gitEnvironment(session.environment),
          providerExecution: true,
          timeoutMs: allocateProviderTimeout(),
          maxBuffer: 0, overflow: "truncate", onStdout: chunk => transcript.write(chunk),
          signal,
        },
      );
      let assessment;
      try {
        const { report } = transcript.finish();
        assessment = evidence.assessReport(report, context);
        metadata.coverage = assessment.coverage;
      } finally {
        await verifyFinalScope();
        session.verifyPolicy();
      }
      const result = reviewResult(assessment, dependencies.parseReport);
      if (dependencies.parseReport) {
        if (result?.error === undefined) metadata.status = "reviewed";
        return result;
      }
      metadata.status = assessment.coverage === "limited" ? "partial review" : "reviewed";
      return `${reportHeader()}\nMetadata: ${metaFile}\n\n${result}`;
    } catch (error) {
      error.providerError ??= error.exitCode != null ? error.stderr ?? "" : error.message;
      error.message += `\n${reportHeader()}\nMetadata: ${metaFile}`;
      throw error;
    } finally {
      try {
        writeFileSync(metaFd, JSON.stringify({ ...metadata, model: transcript.model,
          reportedPermissionMode: transcript.permissionMode }, null, 2) + "\n");
      } finally {
        closeSync(metaFd);
      }
    }
  });
}

runAdapterCli(import.meta.url, "cursor-review", parseArgs, runCursorReview);

export {
  buildCursorArgs,
  parseArgs,
  parseCursorResult,
  runCursorReview,
};
