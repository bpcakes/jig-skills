#!/usr/bin/env node

import { writeFileSync } from "node:fs";
import { gitEnvironment } from "./git-environment.mjs";
import { childEnvironment } from "./provider-launch.mjs";
import { resolveCursorOptions } from "./review-options.mjs";
import { runCommand } from "./review-context.mjs";
import {
  filePromptInstruction,
  parseScopedArgs,
  runAdapterCli,
  runAdapterSession,
} from "./adapter-runtime.mjs";

const MAX_CURSOR_OUTPUT_BYTES = 4 * 1024 * 1024;

function parseArgs(argv) {
  return parseScopedArgs(argv, {
    extraFlags: { "--model": "model", "--effort": "effort", "--speed": "speed" },
    finalize: (options) => ({ ...options, ...resolveCursorOptions(options, "--") }),
  });
}

function normalizeCursorOptions(options) {
  if (options.model != null && options.effort != null && options.speed != null) {
    let derived = null;
    try {
      derived = resolveCursorOptions({ effort: options.effort, speed: options.speed }, "--");
    } catch {
      // Invalid effort/speed paired with model fails with the combination error below.
    }
    if (derived && options.model === derived.model) return derived;
  }
  return resolveCursorOptions(options, "--");
}

function buildCursorArgs(options, scope, promptDirectory, promptPath) {
  return [
    "--print",
    "--mode",
    "ask",
    "--sandbox",
    "enabled",
    "--trust",
    "--workspace",
    scope.repoRoot,
    "--add-dir",
    promptDirectory,
    "--model",
    normalizeCursorOptions(options).model,
    "--output-format",
    "text",
    filePromptInstruction(promptPath),
  ];
}

function parseCursorResult(stdout) {
  const report = stdout.toString("utf8").trim();
  if (!report) throw new Error("Cursor returned no review output.");
  return report;
}

async function runCursorReview(options, dependencies = {}) {
  return runAdapterSession({
    label: "Cursor",
    options,
    dependencies,
    normalizeOptions: (opts) => ({ ...opts, ...normalizeCursorOptions(opts) }),
    execute: async ({ options: opts, scope, evidence, signal, buildPrompt, startTranscript, allocateProviderTimeout }) => {
      const promptDirectory = evidence.directory;
      const promptPath = evidence.sourcePath("review-prompt.md");
      const prompt = buildPrompt();
      // A cancelled run has already discarded its directory.
      signal?.throwIfAborted();
      writeFileSync(promptPath, prompt, { encoding: "utf8", flag: "wx", mode: 0o600 });
      const cursorBin = dependencies.cursorBin ?? process.env.JIG_CURSOR_BIN ?? "cursor-agent";
      // Text output carries only the final report, so that is all this record
      // holds: it does not show which files or commands the reviewer used.
      const transcript = startTranscript("cursor", "final-output");
      const result = await runCommand(
        cursorBin,
        buildCursorArgs(opts, scope, promptDirectory, promptPath),
        {
          cwd: scope.repoRoot,
          env: gitEnvironment(childEnvironment(process.env)),
          timeoutMs: allocateProviderTimeout(),
          maxBuffer: MAX_CURSOR_OUTPUT_BYTES,
          onStdout: (chunk) => transcript?.write(chunk),
          signal,
        },
      );
      return () => parseCursorResult(result.stdout);
    },
  });
}

runAdapterCli(import.meta.url, "cursor-review", parseArgs, runCursorReview);

export {
  buildCursorArgs,
  parseArgs,
  parseCursorResult,
  runCursorReview,
};
