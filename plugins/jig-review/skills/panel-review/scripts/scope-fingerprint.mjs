#!/usr/bin/env node

import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  createReadStream,
  fstatSync,
  lstatSync,
  openSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  gitText as runGitText,
  inspectScope,
  parseGitlinks,
  registeredSubmodulePaths as readRegisteredSubmodulePaths,
  remainingTimeout,
  runGitCommand,
  sameFileState,
  splitNull,
} from "./git-runtime.mjs";
import {
  exclusionsForSubtree,
  gitPathspec,
  normalizeExcludePaths,
} from "./review-exclusions.mjs";
import { installSignalCancellation } from "./signal-cancellation.mjs";

const DEFAULT_FINGERPRINT_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_GIT_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_PATH_INVENTORY_ENTRIES = 256;
const MAX_PATH_INVENTORY_JSON_BYTES = 32 * 1024;
const RAW_PATH_PREFIX = "raw-path:";
const UTF8_PATH_PREFIX = "utf8-path:";
const PATH_INVENTORY_LIMITS = Object.freeze({
  maxEntriesPerList: MAX_PATH_INVENTORY_ENTRIES,
  maxJsonBytesPerList: MAX_PATH_INVENTORY_JSON_BYTES,
});

function parseArgs(argv) {
  const options = {
    cwd: process.cwd(),
    scope: null,
    base: null,
    includeWorkingTree: false,
    timeoutMs: DEFAULT_FINGERPRINT_TIMEOUT_MS,
    excludePaths: [],
  };
  const seen = new Set();

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!["--cwd", "--scope", "--base", "--include-working-tree", "--timeout-ms", "--exclude-path"].includes(argument)) {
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
    if (!value) throw new Error(`Missing value for ${argument}`);
    if (argument === "--exclude-path") {
      options.excludePaths.push(value);
    } else if (argument === "--timeout-ms") {
      options.timeoutMs = Number(value);
      if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1) {
        throw new Error("--timeout-ms must be a positive integer.");
      }
    } else {
      options[argument.slice(2)] = value;
    }
    index += 1;
  }

  if (!options.scope) throw new Error("Missing required --scope.");
  if (!["working-tree", "branch"].includes(options.scope)) {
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
  options.excludePaths = normalizeExcludePaths(options.excludePaths);

  return options;
}

const assertWithinDeadline = (deadlineAt) => remainingTimeout(deadlineAt, Infinity, "fingerprint capture exceeded its deadline");

function fingerprintGitOptions(deadlineAt, signal = null) {
  return {
    deadlineAt,
    signal,
    maxBuffer: MAX_GIT_OUTPUT_BYTES,
    cancelMessage: "fingerprint capture cancelled",
    deadlineMessage: "fingerprint capture exceeded its deadline",
    formatExitError: (_, __, detail, args) => `git ${args[0]} failed${detail ? `: ${detail}` : ""}`,
  };
}

async function runGit(cwd, args, deadlineAt, signal = null) {
  return (await runGitCommand(cwd, args, fingerprintGitOptions(deadlineAt, signal))).stdout;
}

const gitText = (cwd, args, deadlineAt, signal = null) => runGitText(cwd, args, fingerprintGitOptions(deadlineAt, signal));

function hashField(hash, label, value) {
  hash.update(label, "utf8");
  hash.update("\0", "utf8");
  hash.update(value);
  hash.update("\0", "utf8");
}

function absoluteBufferPath(repoRoot, relativePath) {
  return Buffer.concat([
    Buffer.from(repoRoot),
    Buffer.from(path.sep),
    relativePath,
  ]);
}

function childRepositoryPath(repoRoot, relativePath) {
  const rawPath = absoluteBufferPath(repoRoot, relativePath);
  const roundTripsUtf8 = Buffer.from(relativePath.toString("utf8"), "utf8")
    .equals(relativePath);
  return typeof repoRoot === "string" && roundTripsUtf8
    ? rawPath.toString("utf8")
    : rawPath;
}

function repositoryPathKey(filePath) {
  return realpathSync.native(filePath, { encoding: "buffer" }).toString("hex");
}

function isStrictlyWithinBuffer(child, parent) {
  if (parent.length === 1 && parent[0] === 0x2f) return child.length > 1 && child[0] === 0x2f;
  return child.length > parent.length
    && child.subarray(0, parent.length).equals(parent)
    && child[parent.length] === 0x2f;
}

function trimSingleLineEnding(buffer) {
  let end = buffer.length;
  if (end > 0 && buffer[end - 1] === 10) {
    end -= 1;
    if (end > 0 && buffer[end - 1] === 13) end -= 1;
  }
  return buffer.subarray(0, end);
}

function normalizeAbortError(signal, fallbackMessage = "fingerprint capture cancelled") {
  return signal.reason instanceof Error
    ? signal.reason
    : Object.assign(new Error(fallbackMessage), { cancelled: true });
}

function changedFileError() {
  return Object.assign(
    new Error("fingerprint file changed during capture"),
    { changedDuringCapture: true },
  );
}

function pathIssueReason(error) {
  if (error.changedDuringCapture || ["ENOENT", "ELOOP"].includes(error.code)) {
    return "changed-during-capture";
  }
  if (["EACCES", "EPERM"].includes(error.code)) return "unreadable";
  return "file-read-failed";
}

async function hashFile(filePath, expectedStat, deadlineAt, signal = null, { gitBlobAlgorithm = null } = {}) {
  const remaining = assertWithinDeadline(deadlineAt);
  return await new Promise((resolve, reject) => {
    let fileDescriptor;
    try {
      fileDescriptor = openSync(
        filePath,
        fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
      );
      const openedStat = fstatSync(fileDescriptor);
      if (!openedStat.isFile() || !sameFileState(expectedStat, openedStat)) {
        throw changedFileError();
      }
    } catch (error) {
      if (fileDescriptor != null) closeSync(fileDescriptor);
      reject(error);
      return;
    }
    const stream = createReadStream(filePath, { fd: fileDescriptor, autoClose: false });
    const contentHash = createHash("sha256");
    const blobHash = gitBlobAlgorithm ? createHash(gitBlobAlgorithm) : null;
    if (blobHash) blobHash.update(`blob ${expectedStat.size}\0`);
    let bytesRead = 0;
    let closed = false;
    const closeFile = () => {
      if (closed) return;
      closeSync(fileDescriptor);
      closed = true;
    };
    const deadlineError = () => Object.assign(
      new Error("fingerprint file hashing exceeded its deadline"),
      { timedOut: true },
    );
    // destroy() closes the descriptor itself, even with autoClose off, before
    // it emits the error. Closing it again there would throw out of the event
    // handler, or close a descriptor that something else has opened since.
    const abandon = (error) => {
      closed = true;
      stream.destroy(error);
    };
    const handleAbort = () => abandon(normalizeAbortError(signal));
    const timer = setTimeout(
      () => abandon(deadlineError()),
      remaining,
    );
    signal?.addEventListener("abort", handleAbort, { once: true });
    stream.on("data", (chunk) => {
      if (Date.now() >= deadlineAt) {
        abandon(deadlineError());
        return;
      }
      bytesRead += chunk.length;
      contentHash.update(chunk);
      blobHash?.update(chunk);
    });
    stream.on("error", (error) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", handleAbort);
      closeFile();
      reject(error);
    });
    stream.on("end", () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", handleAbort);
      try {
        const finalStat = fstatSync(fileDescriptor);
        if (!sameFileState(expectedStat, finalStat) || bytesRead !== expectedStat.size) {
          throw changedFileError();
        }
        const digest = contentHash.digest();
        resolve(blobHash ? { digest, blobOid: blobHash.digest("hex") } : digest);
      } catch (error) {
        reject(error);
      } finally {
        closeFile();
      }
    });
    if (signal?.aborted) handleAbort();
  });
}

async function hashPathStates(
  hash,
  repoRoot,
  label,
  relativePaths,
  deadlineAt,
  signal = null,
) {
  const issues = [];
  for (const relativePath of relativePaths) {
    assertWithinDeadline(deadlineAt);
    const filePath = absoluteBufferPath(repoRoot, relativePath);
    hashField(hash, `${label}-path`, relativePath);
    let stat;
    try {
      const ancestorState = inspectAncestorsBuffer(repoRoot, relativePath);
      if (ancestorState !== "ok") {
        hashField(hash, `${label}-kind`, Buffer.from("deleted"));
        if (label === "untracked") {
          issues.push({
            path: displayRawPath(relativePath),
            reason: "changed-during-capture",
          });
        }
        continue;
      }
      stat = lstatSync(filePath);
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
        hashField(hash, `${label}-kind`, Buffer.from("deleted"));
        if (label === "untracked") {
          issues.push({
            path: displayRawPath(relativePath),
            reason: "changed-during-capture",
          });
        }
        continue;
      }
      const reason = pathIssueReason(error);
      hashField(hash, `${label}-kind`, Buffer.from("unavailable"));
      hashField(hash, `${label}-issue`, Buffer.from(reason));
      issues.push({ path: displayRawPath(relativePath), reason });
      continue;
    }

    hashField(hash, `${label}-mode`, Buffer.from(stat.mode.toString(8)));
    if (stat.isSymbolicLink()) {
      hashField(hash, `${label}-kind`, Buffer.from("symlink"));
      try {
        hashField(hash, `${label}-target`, readlinkSync(filePath, { encoding: "buffer" }));
      } catch (error) {
        const reason = pathIssueReason(error);
        hashField(hash, `${label}-issue`, Buffer.from(reason));
        issues.push({ path: displayRawPath(relativePath), reason });
      }
    } else if (stat.isFile()) {
      hashField(hash, `${label}-kind`, Buffer.from("file"));
      try {
        const digest = await hashFile(filePath, stat, deadlineAt, signal);
        hashField(hash, `${label}-content-sha256`, digest);
      } catch (error) {
        if (error.timedOut || error.cancelled) throw error;
        if (signal?.aborted) throw error === signal.reason ? error : normalizeAbortError(signal);
        const reason = pathIssueReason(error);
        hashField(hash, `${label}-issue`, Buffer.from(reason));
        issues.push({ path: displayRawPath(relativePath), reason });
      }
    } else if (stat.isDirectory()) {
      hashField(hash, `${label}-kind`, Buffer.from("directory"));
      if (label === "untracked") {
        issues.push({ path: displayRawPath(relativePath), reason: "untracked-directory" });
      }
    } else {
      hashField(hash, `${label}-kind`, Buffer.from("special"));
    }
  }
  return issues;
}

function decodeUtf8Path(rawPath) {
  const decoded = rawPath.toString("utf8");
  return Buffer.from(decoded, "utf8").equals(rawPath) ? decoded : null;
}

function displayRawPath(rawPath) {
  const decoded = decodeUtf8Path(rawPath);
  if (decoded === null) return `${RAW_PATH_PREFIX}${rawPath.toString("hex")}`;
  const hasReservedSegment = decoded.split("/").some((segment) => (
    segment.startsWith(RAW_PATH_PREFIX) || segment.startsWith(UTF8_PATH_PREFIX)
  ));
  return hasReservedSegment
    ? `${UTF8_PATH_PREFIX}${rawPath.toString("hex")}`
    : decoded;
}

const INVENTORY_KEYS = Object.freeze([
  "workingTreePathsDifferingFromIndex",
  "workingTreePathsAbsentFromIndex",
  "dirtySubmodulePaths",
]);

function createInventoryGroup() {
  return Object.fromEntries(INVENTORY_KEYS.map((key) => [key, { paths: [], count: 0, jsonBytes: 4, truncated: false }]));
}

function retainPath(inventory, displayPath) {
  // Conservatively include indentation, a separator, and a newline.
  const jsonBytes = Buffer.byteLength(JSON.stringify(displayPath), "utf8") + 6;
  if (inventory.paths.length >= MAX_PATH_INVENTORY_ENTRIES
    || inventory.jsonBytes + jsonBytes > MAX_PATH_INVENTORY_JSON_BYTES) {
    inventory.truncated = true;
    return;
  }
  inventory.paths.push(displayPath);
  inventory.jsonBytes += jsonBytes;
}

function addPath(inventory, displayPath) {
  inventory.count += 1;
  retainPath(inventory, displayPath);
}

function mergeInventoryGroup(target, source, prefix = "") {
  for (const key of INVENTORY_KEYS) {
    const child = source[key] && !Array.isArray(source[key])
      ? source[key]
      : { paths: source[key], count: source[`${key}Count`], truncated: source[`${key}Truncated`] };
    const inventory = target[key];
    inventory.count += child.count;
    inventory.truncated ||= child.truncated;
    for (const childPath of child.paths) {
      retainPath(inventory, prefix ? `${prefix}/${childPath}` : childPath);
    }
  }
}

function serializeInventoryGroup(group, complete) {
  const finished = Object.fromEntries(INVENTORY_KEYS.map((key) => {
    const inv = group[key];
    inv.paths.sort();
    return [key, { paths: inv.paths, count: inv.count, truncated: inv.truncated || inv.paths.length !== inv.count }];
  }));
  const output = {
    pathInventoryComplete: complete && INVENTORY_KEYS.every((key) => !finished[key].truncated),
    pathInventoryLimits: PATH_INVENTORY_LIMITS,
  };
  for (const key of INVENTORY_KEYS) {
    output[`${key}Count`] = finished[key].count;
    output[`${key}Truncated`] = finished[key].truncated;
  }
  for (const key of INVENTORY_KEYS) output[key] = finished[key].paths;
  return output;
}

function copyInventoryFields(checkout) {
  const output = {
    pathInventoryComplete: checkout.pathInventoryComplete,
    pathInventoryLimits: checkout.pathInventoryLimits,
  };
  for (const key of INVENTORY_KEYS) {
    output[`${key}Count`] = checkout[`${key}Count`];
    output[`${key}Truncated`] = checkout[`${key}Truncated`];
  }
  for (const key of INVENTORY_KEYS) output[key] = checkout[key];
  return output;
}

function inspectAncestorsBuffer(repoRoot, relativePath) {
  for (let slash = relativePath.indexOf(0x2f); slash !== -1; slash = relativePath.indexOf(0x2f, slash + 1)) {
    if (slash === 0) continue;
    const ancestor = absoluteBufferPath(repoRoot, relativePath.subarray(0, slash));
    const stat = lstatSync(ancestor);
    if (stat.isSymbolicLink()) return "symlink";
    if (!stat.isDirectory()) return "not-directory";
  }
  return "ok";
}

function parseFlaggedIndexEntries(indexEntries) {
  const entries = [];
  for (const entry of splitNull(indexEntries)) {
    const separator = entry.indexOf(9);
    if (separator < 0) continue;
    const parts = entry.subarray(0, separator).toString("ascii").split(" ");
    if (parts.length !== 4) continue;
    const [tag, mode, oid, stage] = parts;
    if (stage !== "0" || mode === "160000") continue;
    const code = tag.charCodeAt(0);
    const assumeUnchanged = code >= 0x61 && code <= 0x7a;
    const skipWorktree = tag === "S" || tag === "s";
    if (!assumeUnchanged && !skipWorktree) continue;
    const relativePath = Buffer.from(entry.subarray(separator + 1));
    entries.push({ tag, assumeUnchanged, skipWorktree, mode, oid, relativePath, hex: relativePath.toString("hex") });
  }
  return entries.sort((left, right) => Buffer.compare(left.relativePath, right.relativePath));
}

async function readBooleanGitConfig(repoRoot, key, defaultValue, deadlineAt, signal) {
  try {
    const value = await gitText(repoRoot, ["config", "--bool", key], deadlineAt, signal);
    if (value === "true") return true;
    if (value === "false") return false;
  } catch (error) {
    if (error.timedOut || error.outputLimit || error.cancelled) throw error;
    if (signal?.aborted) throw error === signal.reason ? error : normalizeAbortError(signal);
  }
  return defaultValue;
}

async function hashIndexFlaggedEntries(hash, repoRoot, indexEntries, deadlineAt, signal = null) {
  const entries = parseFlaggedIndexEntries(indexEntries);
  if (entries.length === 0) return { hasChanges: false, changedPaths: [], issues: [] };
  const checkFileMode = await readBooleanGitConfig(repoRoot, "core.filemode", true, deadlineAt, signal);
  const symlinksEnabled = await readBooleanGitConfig(repoRoot, "core.symlinks", true, deadlineAt, signal);
  let hasChanges = false;
  const changedPaths = [];
  const issues = [];

  for (const { tag, assumeUnchanged, skipWorktree, mode, oid, relativePath, hex } of entries) {
    assertWithinDeadline(deadlineAt);
    const displayPath = displayRawPath(relativePath);
    const filePath = absoluteBufferPath(repoRoot, relativePath);
    hashField(hash, "flagged-path", relativePath);
    hashField(hash, "flagged-tag", Buffer.from(tag));

    let stat;
    try {
      const ancestorState = inspectAncestorsBuffer(repoRoot, relativePath);
      if (ancestorState !== "ok") {
        hashField(hash, "flagged-kind", Buffer.from("deleted"));
        hasChanges = true;
        changedPaths.push({ hex, displayPath });
        issues.push({ path: displayPath, reason: "hidden-working-tree-change" });
        continue;
      }
      stat = lstatSync(filePath);
    } catch (error) {
      if (error?.code === "ENOENT") {
        if (skipWorktree && !assumeUnchanged) {
          hashField(hash, "flagged-kind", Buffer.from("sparse-absent"));
          continue;
        }
        hashField(hash, "flagged-kind", Buffer.from("deleted"));
        hasChanges = true;
        changedPaths.push({ hex, displayPath });
        issues.push({ path: displayPath, reason: "hidden-working-tree-change" });
        continue;
      }
      if (error?.code === "ENOTDIR") {
        hashField(hash, "flagged-kind", Buffer.from("deleted"));
        hasChanges = true;
        changedPaths.push({ hex, displayPath });
        issues.push({ path: displayPath, reason: "hidden-working-tree-change" });
        continue;
      }
      const reason = pathIssueReason(error);
      hashField(hash, "flagged-kind", Buffer.from("unavailable"));
      hashField(hash, "flagged-issue", Buffer.from(reason));
      hasChanges = true;
      issues.push({ path: displayPath, reason });
      continue;
    }

    hashField(hash, "flagged-mode", Buffer.from(stat.mode.toString(8)));
    const gitBlobAlgorithm = oid.length === 64 ? "sha256" : "sha1";
    let matchesIndex = false;
    if (stat.isSymbolicLink()) {
      hashField(hash, "flagged-kind", Buffer.from("symlink"));
      try {
        const target = readlinkSync(filePath, { encoding: "buffer" });
        hashField(hash, "flagged-target", target);
        const targetOid = createHash(gitBlobAlgorithm)
          .update(`blob ${target.length}\0`)
          .update(target)
          .digest("hex");
        matchesIndex = mode === "120000" && targetOid === oid;
      } catch (error) {
        const reason = pathIssueReason(error);
        hashField(hash, "flagged-issue", Buffer.from(reason));
        hasChanges = true;
        issues.push({ path: displayPath, reason });
        continue;
      }
    } else if (stat.isFile()) {
      hashField(hash, "flagged-kind", Buffer.from("file"));
      try {
        const { digest, blobOid } = await hashFile(filePath, stat, deadlineAt, signal, { gitBlobAlgorithm });
        hashField(hash, "flagged-content-sha256", digest);
        if (mode === "120000") matchesIndex = !symlinksEnabled && blobOid === oid;
        else if (mode === "100644" || mode === "100755") {
          matchesIndex = blobOid === oid && (!checkFileMode || Boolean(stat.mode & 0o100) === (mode === "100755"));
        }
      } catch (error) {
        if (error.timedOut || error.cancelled) throw error;
        if (signal?.aborted) throw error === signal.reason ? error : normalizeAbortError(signal);
        const reason = pathIssueReason(error);
        hashField(hash, "flagged-issue", Buffer.from(reason));
        hasChanges = true;
        issues.push({ path: displayPath, reason });
        continue;
      }
    } else {
      hashField(hash, "flagged-kind", Buffer.from(stat.isDirectory() ? "directory" : "special"));
    }

    if (!matchesIndex) {
      hasChanges = true;
      changedPaths.push({ hex, displayPath });
      issues.push({ path: displayPath, reason: "hidden-working-tree-change" });
    }
  }
  return { hasChanges, changedPaths, issues };
}

async function hashTrackedSubmodules(
  hash,
  repoRoot,
  visitedRoots,
  indexEntries,
  deadlineAt,
  signal = null,
  excludePaths = [],
) {
  const entries = parseGitlinks(indexEntries, { deduplicate: true });
  const registeredPaths = entries.length > 0
    ? await readRegisteredSubmodulePaths(repoRoot, { ...fingerprintGitOptions(deadlineAt, signal), hex: true })
    : new Set();
  let hasChanges = false;
  let submoduleCount = 0;
  const issues = [];
  const inventories = createInventoryGroup();

  const recordMissingWorktree = (relativePath, displayPath, unregisteredState) => {
    const registered = registeredPaths.has(relativePath.toString("hex"));
    hashField(hash, "submodule-state", Buffer.from(registered ? "registered-worktree-missing" : unregisteredState));
    if (registered) {
      issues.push({ path: displayPath, reason: "registered-submodule-worktree-missing" });
      hasChanges = true;
    }
  };

  for (const { oid: expectedOid, relativePath } of entries) {
    assertWithinDeadline(deadlineAt);
    const displayPath = displayRawPath(relativePath);
    const decodedPath = decodeUtf8Path(relativePath);
    const subtree = decodedPath === null
      ? { excluded: false, excludePaths: [] }
      : exclusionsForSubtree(excludePaths, decodedPath);
    if (subtree.excluded) continue;
    hashField(hash, "submodule-path", relativePath);
    hashField(hash, "submodule-index-oid", Buffer.from(expectedOid));
    const submodulePath = childRepositoryPath(repoRoot, relativePath);
    let stat;
    try {
      const ancestorState = inspectAncestorsBuffer(repoRoot, relativePath);
      if (ancestorState === "symlink") {
        hashField(hash, "submodule-state", Buffer.from("symlink-ancestor"));
        issues.push({ path: displayPath, reason: "submodule-symlink-ancestor" });
        hasChanges = true;
        continue;
      }
      if (ancestorState === "not-directory") {
        hashField(hash, "submodule-state", Buffer.from("not-directory"));
        issues.push({ path: displayPath, reason: "submodule-path-not-directory" });
        hasChanges = true;
        continue;
      }
      stat = lstatSync(submodulePath);
    } catch (error) {
      if (error?.code === "ENOENT") {
        recordMissingWorktree(relativePath, displayPath, "absent");
        continue;
      }
      if (error?.code === "ENOTDIR") {
        hashField(hash, "submodule-state", Buffer.from("not-directory"));
        issues.push({ path: displayPath, reason: "submodule-path-not-directory" });
        hasChanges = true;
        continue;
      }
      if (["EACCES", "EPERM"].includes(error?.code)) {
        hashField(hash, "submodule-state", Buffer.from("unreadable"));
        issues.push({ path: displayPath, reason: "submodule-unreadable" });
        hasChanges = true;
        continue;
      }
      throw error;
    }

    if (!stat.isDirectory()) {
      hashField(hash, "submodule-state", Buffer.from("not-directory"));
      issues.push({ path: displayPath, reason: "submodule-path-not-directory" });
      hasChanges = true;
      continue;
    }

    try {
      const prefix = trimSingleLineEnding(
        await runGit(submodulePath, ["rev-parse", "--show-prefix"], deadlineAt, signal),
      );
      if (prefix.length > 0) {
        recordMissingWorktree(relativePath, displayPath, "uninitialized");
        continue;
      }
      const canonicalParent = realpathSync.native(repoRoot, { encoding: "buffer" });
      const canonicalChild = realpathSync.native(submodulePath, { encoding: "buffer" });
      const gitToplevel = realpathSync.native(
        trimSingleLineEnding(await runGit(submodulePath, ["rev-parse", "--show-toplevel"], deadlineAt, signal)),
        { encoding: "buffer" },
      );
      if (!isStrictlyWithinBuffer(canonicalChild, canonicalParent) || !gitToplevel.equals(canonicalChild)) {
        hashField(hash, "submodule-state", Buffer.from("outside-repository"));
        issues.push({ path: displayPath, reason: "submodule-outside-repository" });
        hasChanges = true;
        continue;
      }
      const canonicalRootKey = canonicalChild.toString("hex");
      if (visitedRoots.has(canonicalRootKey)) {
        hashField(hash, "submodule-state", Buffer.from("cycle"));
        continue;
      }

      hashField(hash, "submodule-state", Buffer.from("initialized"));
      const submoduleHead = await gitText(submodulePath, [
        "rev-parse",
        "--verify",
        "--end-of-options",
        "HEAD^{commit}",
      ], deadlineAt, signal);
      hashField(hash, "submodule-head", Buffer.from(submoduleHead));
      if (submoduleHead !== expectedOid) addPath(inventories.workingTreePathsDifferingFromIndex, displayPath);
      const result = await workingTreeFingerprint(
        submodulePath,
        submoduleHead,
        visitedRoots,
        deadlineAt,
        signal,
        subtree.excludePaths,
      );
      hashField(hash, "submodule-fingerprint", Buffer.from(result.fingerprint));
      if (result.hasChanges) addPath(inventories.dirtySubmodulePaths, displayPath);
      mergeInventoryGroup(inventories, result, displayPath);
      hasChanges ||= submoduleHead !== expectedOid || result.hasChanges;
      submoduleCount += 1 + result.submoduleCount;
      issues.push(...result.issues.map((issue) => ({
        ...issue,
        path: issue.path ? `${displayPath}/${issue.path}` : displayPath,
      })));
    } catch (error) {
      if (error.timedOut || error.outputLimit || error.cancelled) throw error;
      if (signal?.aborted) throw error === signal.reason ? error : normalizeAbortError(signal);
      hashField(hash, "submodule-state", Buffer.from("unavailable"));
      issues.push({ path: displayPath, reason: "submodule-unavailable" });
      hasChanges = true;
    }
  }

  for (const key of INVENTORY_KEYS) inventories[key].paths.sort();
  return { hasChanges, submoduleCount, issues, inventories };
}

async function workingTreeFingerprint(
  repoRoot,
  headOid,
  visitedRoots = new Set(),
  deadlineAt = Date.now() + DEFAULT_FINGERPRINT_TIMEOUT_MS,
  signal = null,
  excludePaths = [],
) {
  assertWithinDeadline(deadlineAt);
  visitedRoots.add(repositoryPathKey(repoRoot));
  const hash = createHash("sha256");
  hashField(hash, "scope", Buffer.from("working-tree"));
  hashField(hash, "head", Buffer.from(headOid ?? "unborn"));
  for (const excludedPath of excludePaths) {
    hashField(hash, "exclude-path", Buffer.from(excludedPath));
  }
  const pathspec = gitPathspec(excludePaths);

  const status = await runGit(repoRoot, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--ignore-submodules=all",
    ...pathspec,
  ], deadlineAt, signal);
  hashField(hash, "status", status);

  const indexEntries = await runGit(
    repoRoot,
    ["ls-files", "-v", "--stage", "-z", ...pathspec],
    deadlineAt,
    signal,
  );
  hashField(hash, "index-entries", indexEntries);

  const staged = await runGit(repoRoot, [
    "diff",
    "--cached",
    "--name-only",
    "--no-ext-diff",
    "--no-textconv",
    "--ignore-submodules=none",
    "-z",
    ...pathspec,
  ], deadlineAt, signal);
  hashField(hash, "staged-paths", staged);

  const unstaged = splitNull(await runGit(repoRoot, [
    "diff",
    "--name-only",
    "--no-ext-diff",
    "--no-textconv",
    "--ignore-submodules=all",
    "-z",
    ...pathspec,
  ], deadlineAt, signal)).sort(Buffer.compare);
  const pathIssues = await hashPathStates(
    hash,
    repoRoot,
    "unstaged",
    unstaged,
    deadlineAt,
    signal,
  );

  const untracked = splitNull(await runGit(repoRoot, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
    ...pathspec,
  ], deadlineAt, signal)).sort(Buffer.compare);

  pathIssues.push(...await hashPathStates(
    hash,
    repoRoot,
    "untracked",
    untracked,
    deadlineAt,
    signal,
  ));

  const flagged = await hashIndexFlaggedEntries(hash, repoRoot, indexEntries, deadlineAt, signal);
  const submodules = await hashTrackedSubmodules(
    hash,
    repoRoot,
    visitedRoots,
    indexEntries,
    deadlineAt,
    signal,
    excludePaths,
  );
  const issues = [...pathIssues, ...flagged.issues, ...submodules.issues];
  const inventories = createInventoryGroup();
  const unstagedHex = new Set();
  for (const rawPath of unstaged) {
    unstagedHex.add(rawPath.toString("hex"));
    addPath(inventories.workingTreePathsDifferingFromIndex, displayRawPath(rawPath));
  }
  for (const { hex, displayPath } of flagged.changedPaths) {
    if (!unstagedHex.has(hex)) addPath(inventories.workingTreePathsDifferingFromIndex, displayPath);
  }
  for (const rawPath of untracked) addPath(inventories.workingTreePathsAbsentFromIndex, displayRawPath(rawPath));
  mergeInventoryGroup(inventories, submodules.inventories);
  const fingerprint = hash.digest("hex");
  const complete = issues.length === 0;

  return {
    scope: "working-tree",
    repoRoot,
    headOid,
    baseOid: null,
    mergeBaseOid: null,
    hasChanges: status.length > 0 || staged.length > 0 || unstaged.length > 0 || untracked.length > 0
      || flagged.hasChanges || submodules.hasChanges,
    submoduleCount: submodules.submoduleCount,
    complete,
    issues,
    excludePaths,
    fingerprint,
    ...serializeInventoryGroup(inventories, complete),
  };
}

async function branchFingerprint(
  { repoRoot, headOid, baseOid, mergeBaseOid, excludePaths, includeWorkingTree },
  deadlineAt,
  signal = null,
) {
  const changedPaths = await runGit(repoRoot, [
    "diff",
    "--name-only",
    "--ignore-submodules=none",
    "-z",
    `${mergeBaseOid}..${headOid}`,
    ...gitPathspec(excludePaths),
  ], deadlineAt, signal);
  const checkout = await workingTreeFingerprint(
    repoRoot,
    headOid,
    new Set(),
    deadlineAt,
    signal,
    includeWorkingTree ? excludePaths : [],
  );
  const hash = createHash("sha256");
  hashField(hash, "scope", Buffer.from("branch"));
  if (includeWorkingTree) hashField(hash, "include-working-tree", Buffer.from("true"));
  hashField(hash, "head", Buffer.from(headOid));
  hashField(hash, "base", Buffer.from(baseOid));
  hashField(hash, "merge-base", Buffer.from(mergeBaseOid));
  hashField(hash, "checkout-fingerprint", Buffer.from(checkout.fingerprint));
  for (const excludedPath of excludePaths) {
    hashField(hash, "exclude-path", Buffer.from(excludedPath));
  }

  return {
    scope: "branch",
    repoRoot,
    headOid,
    baseOid,
    mergeBaseOid,
    reviewedContent: {
      version: 1, comparison: "fixed-merge-base-to-tip",
      tree: await gitText(repoRoot, ["rev-parse", `${headOid}^{tree}`], deadlineAt, signal),
      baseTree: await gitText(repoRoot, ["rev-parse", `${mergeBaseOid}^{tree}`], deadlineAt, signal),
    },
    hasChanges: changedPaths.length > 0 || (includeWorkingTree && checkout.hasChanges),
    includeWorkingTree,
    ...(!includeWorkingTree ? { checkoutClean: !checkout.hasChanges } : {}),
    submoduleCount: checkout.submoduleCount,
    complete: checkout.complete,
    issues: checkout.issues,
    excludePaths,
    fingerprint: hash.digest("hex"),
    ...copyInventoryFields(checkout),
  };
}

async function captureFingerprint(options) {
  const deadlineAt = Date.now() + (options.timeoutMs ?? DEFAULT_FINGERPRINT_TIMEOUT_MS);
  const inspected = await inspectScope(
    options,
    fingerprintGitOptions(deadlineAt, options.signal),
    { resolveExclusionsBeforeMergeBase: true },
  );
  const result = inspected.scope === "working-tree"
    ? await workingTreeFingerprint(
      inspected.repoRoot,
      inspected.headOid,
      new Set(),
      deadlineAt,
      options.signal,
      inspected.excludePaths,
    )
    : await branchFingerprint(inspected, deadlineAt, options.signal);
  return {
    ...result,
    excludePaths: inspected.excludePaths,
    explicitExcludePaths: inspected.explicitExcludePaths,
    reviewIgnorePaths: inspected.reviewIgnorePaths,
    reviewIgnoreRevision: inspected.reviewIgnoreRevision,
  };
}

async function main() {
  const cancellation = installSignalCancellation({ subject: "fingerprint capture" });
  try {
    const result = await captureFingerprint({
      ...parseArgs(process.argv.slice(2)),
      signal: cancellation.signal,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    if (cancellation.parentSignal && !error.parentSignal) error.parentSignal = cancellation.parentSignal;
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
    process.stderr.write(`scope-fingerprint: ${error.message}\n`);
    process.exitCode = error.timedOut ? 124 : 1;
  });
}

export {
  captureFingerprint,
  parseArgs,
  runGit,
};
