import { spawn } from "node:child_process";
import { closeSync, constants as fsConstants, existsSync, openSync, statSync } from "node:fs";
import path from "node:path";
import { localGitEnvironment } from "./git-environment.mjs";
import { enforcedGit, gitStdio } from "./git-lease.mjs";
import { decodeFilterNames, filterConfigArgs, gitSafetyArgs } from "./git-no-exec.mjs";
import { normalizeExcludePaths, resolveReviewExclusions } from "./review-exclusions.mjs";

// Linux guarantees /proc/self/fd entries can preserve raw path bytes across
// spawn. Other platforms degrade non-UTF-8 submodule coverage instead of
// relying on implementation-specific /dev/fd spawn ordering.
const FD_DIRECTORY = existsSync("/proc/self/fd") ? "/proc/self/fd" : null;
const GIT_TIMEOUT_MS = 2 * 60 * 1000;
const DEFAULT_KILL_GRACE_MS = 500;
const DEFAULT_STDIO_DRAIN_MS = 500;
const MAX_METADATA_BYTES = 256 * 1024;
const MAX_ERROR_BYTES = 4 * 1024;

function tailBuffer(previous, chunk, limit = MAX_ERROR_BYTES) {
  const combined = previous.length ? Buffer.concat([previous, chunk]) : Buffer.from(chunk);
  return combined.length <= limit ? combined : combined.subarray(combined.length - limit);
}

function tailText(buffer) {
  return buffer?.length ? buffer.toString("utf8").trim() : "";
}

function signalProcessTree(child, signal) {
  if (!child.pid) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall back to the direct process when the group already disappeared.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // The process may already have exited.
  }
}

// Node reports a working directory that is missing, or is not a directory, as
// ENOENT or ENOTDIR on the command, which reads as the binary not existing.
// Keep the error code and name the directory as the cause.
function spawnFailure(error, cwd) {
  if (cwd == null || !["ENOENT", "ENOTDIR"].includes(error?.code) || Buffer.isBuffer(cwd)) return error;
  try {
    if (statSync(cwd).isDirectory()) return error;
  } catch {
    // Missing or unreadable: the directory explains the failure.
  }
  error.message = `${error.message}: the working directory ${JSON.stringify(cwd)} is not an existing directory`;
  return error;
}

function commandError(command, message, properties = {}) {
  return Object.assign(new Error(`${command} failed: ${message}`), properties);
}

function remainingTimeout(
  deadlineAt,
  maximum = GIT_TIMEOUT_MS,
  message = "adapter failed: exceeded its overall deadline",
) {
  if (deadlineAt == null) return maximum;
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) throw Object.assign(new Error(message), { timedOut: true });
  return Math.min(maximum, remaining);
}

function abortReason(signal, cancelMessage) {
  return signal?.reason instanceof Error
    ? signal.reason
    : Object.assign(new Error(cancelMessage), { cancelled: true });
}

function runCommand(command, args, options = {}) {
  const label = options.label ?? command;
  const maxBuffer = options.maxBuffer ?? MAX_METADATA_BYTES;
  const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS;
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const stdioDrainMs = options.stdioDrainMs ?? DEFAULT_STDIO_DRAIN_MS;
  const overflow = options.overflow ?? "error";
  const hasInput = options.input !== undefined;
  const cancelError = () => abortReason(options.signal, options.cancelMessage ?? `${label} failed: cancelled`);

  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(cancelError());
      return;
    }
    let directoryFd = null;
    let closedDirectoryFd = false;
    let child = null;
    let settled = false;
    let terminalError = null;
    let killTimer = null;
    let hardSettleTimer = null;
    let drainTimer = null;
    let timeoutTimer = null;
    let stdoutBytes = 0;
    let truncated = false;
    let stderr = Buffer.alloc(0);
    const stdout = [];
    let exitCode = null;
    let exitSignal = null;
    let exitSeen = false;
    let stdoutEnded = false;

    const closeDirectoryFd = () => {
      if (directoryFd !== null && !closedDirectoryFd) {
        closeSync(directoryFd);
        closedDirectoryFd = true;
      }
    };
    const cleanup = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      if (hardSettleTimer) clearTimeout(hardSettleTimer);
      if (drainTimer) clearTimeout(drainTimer);
      options.signal?.removeEventListener("abort", handleAbort);
      closeDirectoryFd();
    };
    const finish = (error = null) => {
      if (settled) return;
      settled = true;
      if (child) signalProcessTree(child, "SIGKILL");
      cleanup();
      if (error) {
        if (error !== options.signal?.reason) {
          try {
            if (error.stderr == null) error.stderr = tailText(stderr);
          } catch {
            // Preserve caller-owned or non-extensible errors untouched.
          }
        }
        reject(error);
        return;
      }
      if (exitCode !== 0) {
        const detail = tailText(stderr);
        const message = options.formatExitError
          ? options.formatExitError(exitCode, exitSignal, detail)
          : `${command} exited with ${exitCode ?? `signal ${exitSignal}`}${detail ? `: ${detail}` : ""}`;
        const failure = Object.assign(new Error(message), { exitCode, stderr: detail });
        // A provider may report its failure on stdout; keep it non-enumerable so
        // logging or serializing the error never dumps the full output.
        Object.defineProperty(failure, "stdout", { value: Buffer.concat(stdout) });
        reject(failure);
        return;
      }
      resolve({ stdout: Buffer.concat(stdout), truncated });
    };
    const closeStdio = () => {
      child?.stdin?.destroy();
      child?.stdout?.destroy();
      child?.stderr?.destroy();
    };
    const settlementError = () => terminalError
      ?? (exitCode === 0 && !stdoutEnded
        ? commandError(label, "stdout did not finish before command settlement", { outputIncomplete: true })
        : null);
    const terminate = (error) => {
      if (!terminalError) terminalError = error;
      if (child) signalProcessTree(child, "SIGTERM");
      if (!killTimer) {
        killTimer = setTimeout(() => { if (child) signalProcessTree(child, "SIGKILL"); }, killGraceMs);
      }
      if (!hardSettleTimer) {
        hardSettleTimer = setTimeout(() => {
          if (child) signalProcessTree(child, "SIGKILL");
          closeStdio();
          finish(terminalError);
        }, killGraceMs + stdioDrainMs);
      }
    };
    const handleAbort = () => terminate(cancelError());

    try {
      if (Buffer.isBuffer(options.cwd)) {
        if (!FD_DIRECTORY) {
          throw new Error("Raw-byte Git paths require /proc/self/fd or /dev/fd support.");
        }
        directoryFd = openSync(
          options.cwd,
          fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
        );
      }
      const streams = [
        hasInput ? "pipe" : "ignore",
        "pipe",
        "pipe",
        ...(directoryFd === null ? [] : [directoryFd]),
      ];
      child = spawn(command, args, {
        cwd: directoryFd === null ? options.cwd : `${FD_DIRECTORY}/3`,
        env: options.env ?? process.env,
        detached: process.platform !== "win32",
        stdio: options.inheritGitLease ? gitStdio(streams) : streams,
        windowsHide: true,
      });
      child.on("error", (error) => finish(spawnFailure(error, options.cwd)));
      timeoutTimer = setTimeout(
        () => terminate(commandError(label, `timed out after ${timeoutMs} ms`, { timedOut: true })),
        timeoutMs,
      );
      child.stdout?.on("data", (chunk) => {
        if (terminalError) return;
        try {
          options.onStdout?.(chunk);
        } catch (error) {
          terminate(error);
          return;
        }
        const remaining = Math.max(0, maxBuffer - stdoutBytes);
        if (remaining > 0) {
          const kept = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
          stdout.push(Buffer.from(kept));
          stdoutBytes += kept.length;
        }
        if (chunk.length > remaining) {
          truncated = true;
          if (overflow === "error") {
            terminate(commandError(label, `output exceeded ${maxBuffer} bytes`, { outputLimit: true }));
          }
        }
      });
      child.stdout?.on("end", () => {
        stdoutEnded = true;
      });
      child.stderr?.on("data", (chunk) => {
        stderr = tailBuffer(stderr, chunk);
      });
      child.on("exit", (code, signal) => {
        exitSeen = true;
        exitCode = code;
        exitSignal = signal;
        if (!drainTimer) {
          drainTimer = setTimeout(() => {
            const error = settlementError();
            signalProcessTree(child, "SIGKILL");
            closeStdio();
            finish(error);
          }, stdioDrainMs);
        }
      });
      child.on("close", (code, signal) => {
        if (!exitSeen) {
          exitCode = code;
          exitSignal = signal;
        }
        finish(settlementError());
      });
      child.stdin?.on("error", (error) => {
        if (error.code !== "EPIPE") terminate(commandError(label, error.message));
      });
      options.signal?.addEventListener("abort", handleAbort, { once: true });
      if (options.signal?.aborted) handleAbort();
      else child.stdin?.end(options.input);
    } catch (error) {
      cleanup();
      reject(spawnFailure(error, options.cwd));
    }
  });
}

async function runGitCommand(cwd, args, options = {}) {
  const label = `git ${args[0]}`;
  const cancelMessage = options.cancelMessage ?? `${label} failed: cancelled`;
  const checkSignal = () => {
    if (options.signal?.aborted) throw abortReason(options.signal, cancelMessage);
  };
  const resolveTimeout = () => remainingTimeout(
    options.deadlineAt,
    options.timeoutMs ?? GIT_TIMEOUT_MS,
    options.deadlineMessage,
  );
  checkSignal();
  const maxBuffer = options.maxBuffer ?? MAX_METADATA_BYTES;
  const settings = {
    cwd,
    env: options.env ? { ...localGitEnvironment(), ...options.env } : localGitEnvironment(),
    inheritGitLease: true,
    maxBuffer,
    overflow: options.overflow ?? "error",
    killGraceMs: options.killGraceMs,
    signal: options.signal,
    cancelMessage,
  };
  let filterNames = "";
  if (enforcedGit()) {
    try {
      const probe = await runCommand("git", gitSafetyArgs(filterConfigArgs), {
        ...settings,
        label: "git config",
        timeoutMs: resolveTimeout(),
        maxBuffer: Math.max(maxBuffer, 1024 * 1024),
        overflow: "error",
        formatExitError: options.formatExitError
          ? (code, sig, detail) => options.formatExitError(code, sig, detail, filterConfigArgs)
          : undefined,
      });
      filterNames = decodeFilterNames(probe.stdout);
    } catch (error) {
      if (error.exitCode !== 1) throw error;
    }
    checkSignal();
  }
  return runCommand("git", gitSafetyArgs(args, filterNames), {
    ...settings,
    label,
    timeoutMs: resolveTimeout(),
    formatExitError: options.formatExitError
      ? (code, sig, detail) => options.formatExitError(code, sig, detail, args)
      : undefined,
    onStdout: options.onStdout,
  });
}

function decodeSingleLinePath(buffer, label = "repository root") {
  let end = buffer.length;
  if (end > 0 && buffer[end - 1] === 10) {
    end -= 1;
    if (end > 0 && buffer[end - 1] === 13) end -= 1;
  }
  const trimmed = buffer.subarray(0, end);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(trimmed);
  } catch {
    throw new Error(`${label} path is not valid UTF-8.`);
  }
}

async function gitText(cwd, args, options = {}) {
  const result = await runGitCommand(cwd, args, options);
  return result.stdout.toString("utf8").replace(/\r?\n$/, "");
}

async function readFileAtRevision(repoRoot, revision, filePath, options = {}) {
  try {
    return (await runGitCommand(
      repoRoot,
      ["cat-file", "blob", `${revision}:${filePath}`],
      options,
    )).stdout.toString("utf8");
  } catch (error) {
    if (error.exitCode !== 128) throw error;
    const entry = (await runGitCommand(
      repoRoot,
      ["ls-tree", "-z", revision, "--", filePath],
      options,
    )).stdout;
    if (entry.length === 0) return null;
    throw error;
  }
}

async function resolveHeadOid(repoRoot, options = {}) {
  try {
    return await gitText(
      repoRoot,
      ["rev-parse", "--verify", "--quiet", "--end-of-options", "HEAD^{commit}"],
      options,
    );
  } catch (error) {
    if (error.exitCode === 1) return null;
    throw error;
  }
}

function splitNull(buffer) {
  const values = [];
  let start = 0;
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] !== 0) continue;
    if (index > start) values.push(Buffer.from(buffer.subarray(start, index)));
    start = index + 1;
  }
  if (start < buffer.length) values.push(Buffer.from(buffer.subarray(start)));
  return values;
}

function parseNullConfigEntries(output) {
  return splitNull(output).map((entry) => {
    const separator = entry.indexOf(10);
    if (separator < 0) return null;
    return {
      key: entry.subarray(0, separator).toString("utf8"),
      value: Buffer.from(entry.subarray(separator + 1)),
    };
  }).filter(Boolean);
}

async function registeredSubmodulePaths(repoRoot, options = {}) {
  // `git submodule init` registers a submodule by copying its URL into the
  // superproject's local config; `deinit` removes that section again.
  const readConfig = async (args) => {
    try {
      return (await runGitCommand(repoRoot, args, options)).stdout;
    } catch (error) {
      if (error.exitCode === 1) return null;
      throw error;
    }
  };
  const configuredUrls = await readConfig(["config", "--null", "--local", "--get-regexp", "^submodule\\..*\\.url$"]);
  if (!configuredUrls) return new Set();
  const configuredPaths = await readConfig(["config", "--null", "--file", ".gitmodules", "--get-regexp", "^submodule\\..*\\.path$"]);
  if (!configuredPaths) return new Set();

  const registeredNames = new Set(parseNullConfigEntries(configuredUrls)
    .map(({ key }) => key.match(/^submodule\.(.*)\.url$/i)?.[1])
    .filter((name) => name != null));
  return new Set(parseNullConfigEntries(configuredPaths)
    .filter(({ key }) => registeredNames.has(key.match(/^submodule\.(.*)\.path$/i)?.[1]))
    .map(({ value }) => (options.hex ? value.toString("hex") : value.toString("utf8"))));
}

function parseGitlinks(indexEntries, { deduplicate = false } = {}) {
  const entries = [];
  for (const entry of splitNull(indexEntries)) {
    const separator = entry.indexOf(9);
    if (separator < 0) continue;
    const header = entry.subarray(0, separator).toString("ascii");
    const parts = header.split(" ");
    const offset = parts.length === 4 ? 1 : 0;
    if (parts[offset] !== "160000") continue;
    const relativePath = Buffer.from(entry.subarray(separator + 1));
    const oid = parts[offset + 1];
    entries.push({ oid, relativePath });
  }
  if (!deduplicate) return entries;
  const byPath = new Map();
  for (const item of entries) byPath.set(item.relativePath.toString("hex"), item);
  return [...byPath.values()].sort((left, right) => Buffer.compare(left.relativePath, right.relativePath));
}

function sameFileState(left, right) {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.mode === right.mode
    && left.size === right.size
    && left.mtimeMs === right.mtimeMs
    && left.ctimeMs === right.ctimeMs;
}

function isWithin(target, parent, { strict = false } = {}) {
  const relative = path.relative(parent, target);
  if (relative === "") return !strict;
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function scopeLabel(scope) {
  if (scope.scope === "working-tree") {
    return scope.headOid ? `working tree at ${scope.headOid}` : "working tree with unborn HEAD";
  }
  return `branch changes ${scope.mergeBaseOid}..${scope.headOid} (base ${scope.baseOid})${scope.includeWorkingTree ? " plus staged, unstaged, untracked, and initialized submodule changes" : ""}`;
}

async function inspectScope(options, gitOptions = {}, { requireCleanBranch = false, resolveExclusionsBeforeMergeBase = false } = {}) {
  if (!["working-tree", "branch"].includes(options.scope)) {
    throw new Error("--scope must be working-tree or branch.");
  }
  if (options.includeWorkingTree != null && typeof options.includeWorkingTree !== "boolean") {
    throw new Error("--include-working-tree must be a boolean.");
  }
  if (options.includeWorkingTree && options.scope !== "branch") {
    throw new Error("--include-working-tree requires branch scope.");
  }
  if (options.scope === "branch" && (typeof options.base !== "string" || !options.base.trim())) {
    throw new Error("Branch scope requires --base.");
  }
  const repoRoot = decodeSingleLinePath(
    (await runGitCommand(options.cwd, ["rev-parse", "--show-toplevel"], gitOptions)).stdout,
  );
  const headOid = await resolveHeadOid(repoRoot, gitOptions);
  let baseOid = null;
  let mergeBaseOid = null;
  const loadExclusions = (revision) => resolveReviewExclusions({
    revision,
    explicitPaths: options.excludePaths,
    readFileAtRevision: (rev, filePath) => readFileAtRevision(repoRoot, rev, filePath, gitOptions),
  });
  let exclusions = null;
  if (options.scope === "branch") {
    if (!headOid) {
      throw new Error("Branch scope requires HEAD to resolve to a commit; use working-tree scope for an unborn repository.");
    }
    if (requireCleanBranch && !options.includeWorkingTree) {
      let status;
      try {
        status = await gitText(repoRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], gitOptions);
      } catch (error) {
        if (error.outputLimit) {
          throw new Error("Branch scope requires a clean checkout, but status exceeded the verification limit.");
        }
        throw error;
      }
      if (status) {
        throw new Error(
          "Branch scope requires a clean checkout so repository tools match the pinned HEAD. Clean the checkout or use --include-working-tree to review branch and local changes together.",
        );
      }
    }
    baseOid = await gitText(repoRoot, ["rev-parse", "--verify", "--end-of-options", `${options.base}^{commit}`], gitOptions);
    if (resolveExclusionsBeforeMergeBase) exclusions = await loadExclusions(baseOid);
    mergeBaseOid = await gitText(repoRoot, ["merge-base", headOid, baseOid], gitOptions);
  }
  exclusions ??= await loadExclusions(options.scope === "branch" ? baseOid : headOid);
  return {
    scope: options.scope,
    repoRoot,
    headOid,
    baseOid,
    mergeBaseOid,
    ...(options.scope === "branch" ? { includeWorkingTree: Boolean(options.includeWorkingTree) } : {}),
    ...exclusions,
  };
}

const DEFAULT_ADAPTER_TIMEOUT_MS = 28 * 60 * 1000;
const MAX_TIMEOUT_MS = 2_147_483_647;

function normalizeTimeoutMs(value, defaultValue = DEFAULT_ADAPTER_TIMEOUT_MS) {
  if (value === undefined) return defaultValue;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > MAX_TIMEOUT_MS) {
    throw new Error(`--timeout-ms must be a positive integer of at most ${MAX_TIMEOUT_MS}.`);
  }
  return value;
}

function normalizeExpectedFingerprint(value, missingMessage = "Missing required --expected-fingerprint.") {
  if (!value) throw new Error(missingMessage);
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/i.test(value)) {
    throw new Error("--expected-fingerprint must be a 64-character hexadecimal SHA-256 value.");
  }
  return value.toLowerCase();
}

function normalizePidFile(value) {
  if (value == null) return null;
  if (typeof value !== "string") throw new Error("--pid-file must be an absolute file path.");
  if (!value.trim()) throw new Error("--pid-file must not be blank.");
  if (/[\0\r\n]/.test(value)) throw new Error("--pid-file must be a single filesystem path.");
  if (!path.isAbsolute(value)) throw new Error("--pid-file must be an absolute file path.");
  if (/[\\/]$/.test(value)) throw new Error("--pid-file must name a file path, not a directory.");
  const base = path.basename(value);
  if (!base || base === "." || base === "..") {
    throw new Error("--pid-file must name a file path, not a directory.");
  }
  // Preserve the path without lexical normalization so symlink/.. resolution
  // matches the OS path the caller reads when signalling the adapter.
  return value;
}

function parseScopedArgs(argv, {
  defaults = {},
  extraFlags = {},
  timeoutMs = DEFAULT_ADAPTER_TIMEOUT_MS,
  requireFingerprint = true,
  allowTaskBrief = true,
  allowPidFile = requireFingerprint,
  finalize = (options) => options,
} = {}) {
  const options = {
    cwd: process.cwd(),
    scope: null,
    base: null,
    includeWorkingTree: false,
    ...defaults,
    ...(requireFingerprint ? { expectedFingerprint: null } : {}),
    timeoutMs,
    excludePaths: [],
  };
  const valueFlags = new Map([
    ["--cwd", "cwd"],
    ["--scope", "scope"],
    ["--base", "base"],
    ["--timeout-ms", "timeoutMs"],
    ["--exclude-path", "excludePaths"],
    ...(allowTaskBrief ? [["--task-brief", "taskBrief"], ["--task-brief-hash", "taskBriefHash"]] : []),
    ...(requireFingerprint ? [["--expected-fingerprint", "expectedFingerprint"]] : []),
    ...(allowPidFile ? [["--pid-file", "pidFile"]] : []),
    ...Object.entries(extraFlags),
  ]);
  const seen = new Set();

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument !== "--include-working-tree" && !valueFlags.has(argument)) {
      throw new Error(`Unsupported argument: ${argument}`);
    }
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
    if (argument === "--exclude-path") options.excludePaths.push(value);
    else if (argument === "--timeout-ms") {
      options.timeoutMs = normalizeTimeoutMs(Number(value));
    } else {
      options[valueFlags.get(argument)] = value;
    }
  }

  if (!options.scope) throw new Error("Missing required --scope.");
  if (!["working-tree", "branch"].includes(options.scope)) {
    throw new Error("--scope must be working-tree or branch.");
  }
  if (options.scope === "branch" && !options.base) throw new Error("Branch scope requires --base.");
  if (options.scope === "working-tree" && options.base) throw new Error("Working-tree scope does not accept --base.");
  if (options.includeWorkingTree && options.scope !== "branch") {
    throw new Error("--include-working-tree requires branch scope.");
  }
  if (requireFingerprint) {
    options.expectedFingerprint = normalizeExpectedFingerprint(options.expectedFingerprint);
  }
  if (allowPidFile && options.pidFile !== undefined) {
    options.pidFile = normalizePidFile(options.pidFile);
  }
  options.excludePaths = normalizeExcludePaths(options.excludePaths);
  return finalize(options);
}

export {
  MAX_METADATA_BYTES,
  decodeSingleLinePath,
  gitText,
  inspectScope,
  isWithin,
  normalizeExpectedFingerprint,
  normalizePidFile,
  normalizeTimeoutMs,
  parseGitlinks,
  parseScopedArgs,
  registeredSubmodulePaths,
  remainingTimeout,
  runCommand,
  runGitCommand,
  sameFileState,
  scopeLabel,
  splitNull,
  tailBuffer,
};
