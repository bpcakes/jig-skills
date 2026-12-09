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
  parseGitlinks,
  readFileAtRevision as readGitFileAtRevision,
  registeredSubmodulePaths as readRegisteredSubmodulePaths,
  remainingTimeout,
  resolveHeadOid as readHeadOid,
  runGitCommand,
  sameFileState,
  splitNull,
} from "./git-runtime.mjs";
import {
  exclusionsForSubtree,
  gitPathspec,
  normalizeExcludePaths,
  resolveReviewExclusions,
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
const readFileAtRevision = (repoRoot, revision, filePath, deadlineAt, signal = null) => readGitFileAtRevision(
  repoRoot, revision, filePath, fingerprintGitOptions(deadlineAt, signal),
);
const resolveHeadOid = (repoRoot, deadlineAt, signal = null) => readHeadOid(repoRoot, fingerprintGitOptions(deadlineAt, signal));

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
  if (Buffer.isBuffer(filePath)) return `raw:${filePath.toString("hex")}`;
  return realpathSync(filePath, { encoding: "buffer" }).toString("hex");
}

function trimLineEnding(buffer) {
  let end = buffer.length;
  while (end > 0 && (buffer[end - 1] === 10 || buffer[end - 1] === 13)) end -= 1;
  return buffer.subarray(0, end);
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

async function hashFile(filePath, expectedStat, deadlineAt, signal = null) {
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
    const handleAbort = () => abandon(signal.reason instanceof Error
      ? signal.reason
      : Object.assign(new Error("fingerprint capture cancelled"), { cancelled: true }));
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
      contentHash.update(chunk);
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
        if (!sameFileState(expectedStat, finalStat)) {
          throw changedFileError();
        }
        resolve(contentHash.digest());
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
      stat = lstatSync(filePath);
    } catch (error) {
      if (error?.code === "ENOENT") {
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

function createPathInventory() {
  return { paths: [], count: 0, jsonBytes: 4, truncated: false };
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

function mergePathInventory(inventory, child, prefix = "") {
  inventory.count += child.count;
  inventory.truncated ||= child.truncated;
  for (const childPath of child.paths) {
    retainPath(inventory, prefix ? `${prefix}/${childPath}` : childPath);
  }
}

function finishPathInventory(inventory) {
  inventory.paths.sort();
  return {
    paths: inventory.paths,
    count: inventory.count,
    truncated: inventory.truncated || inventory.paths.length !== inventory.count,
  };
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
  const pathsDifferingFromIndex = createPathInventory();
  const pathsAbsentFromIndex = createPathInventory();
  const dirtySubmodulePaths = createPathInventory();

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
      stat = lstatSync(submodulePath);
    } catch (error) {
      if (error?.code === "ENOENT") {
        const registered = registeredPaths.has(relativePath.toString("hex"));
        hashField(hash, "submodule-state", Buffer.from(
          registered ? "registered-worktree-missing" : "absent",
        ));
        if (registered) {
          issues.push({
            path: displayRawPath(relativePath),
            reason: "registered-submodule-worktree-missing",
          });
          hasChanges = true;
        }
        continue;
      }
      throw error;
    }

    if (!stat.isDirectory()) {
      hashField(hash, "submodule-state", Buffer.from("not-directory"));
      issues.push({
        path: displayRawPath(relativePath),
        reason: "submodule-path-not-directory",
      });
      hasChanges = true;
      continue;
    }

    try {
      const prefix = trimLineEnding(
        await runGit(submodulePath, ["rev-parse", "--show-prefix"], deadlineAt, signal),
      );
      if (prefix.length > 0) {
        const registered = registeredPaths.has(relativePath.toString("hex"));
        hashField(hash, "submodule-state", Buffer.from(
          registered ? "registered-worktree-missing" : "uninitialized",
        ));
        if (registered) {
          issues.push({
            path: displayRawPath(relativePath),
            reason: "registered-submodule-worktree-missing",
          });
          hasChanges = true;
        }
        continue;
      }
      const canonicalRootKey = repositoryPathKey(submodulePath);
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
      if (submoduleHead !== expectedOid) addPath(pathsDifferingFromIndex, displayPath);
      const result = await workingTreeFingerprint(
        submodulePath,
        submoduleHead,
        visitedRoots,
        deadlineAt,
        signal,
        subtree.excludePaths,
      );
      hashField(hash, "submodule-fingerprint", Buffer.from(result.fingerprint));
      if (result.hasChanges) addPath(dirtySubmodulePaths, displayPath);
      mergePathInventory(pathsDifferingFromIndex, {
        paths: result.workingTreePathsDifferingFromIndex,
        count: result.workingTreePathsDifferingFromIndexCount,
        truncated: result.workingTreePathsDifferingFromIndexTruncated,
      }, displayPath);
      mergePathInventory(pathsAbsentFromIndex, {
        paths: result.workingTreePathsAbsentFromIndex,
        count: result.workingTreePathsAbsentFromIndexCount,
        truncated: result.workingTreePathsAbsentFromIndexTruncated,
      }, displayPath);
      mergePathInventory(dirtySubmodulePaths, {
        paths: result.dirtySubmodulePaths,
        count: result.dirtySubmodulePathsCount,
        truncated: result.dirtySubmodulePathsTruncated,
      }, displayPath);
      hasChanges ||= submoduleHead !== expectedOid || result.hasChanges;
      submoduleCount += 1 + result.submoduleCount;
      issues.push(...result.issues.map((issue) => ({
        ...issue,
        path: issue.path ? `${displayPath}/${issue.path}` : displayPath,
      })));
    } catch (error) {
      if (error.timedOut || error.outputLimit || error.cancelled) throw error;
      hashField(hash, "submodule-state", Buffer.from("unavailable"));
      issues.push({ path: displayPath, reason: "submodule-unavailable" });
      hasChanges = true;
    }
  }

  const differing = finishPathInventory(pathsDifferingFromIndex);
  const absent = finishPathInventory(pathsAbsentFromIndex);
  const dirty = finishPathInventory(dirtySubmodulePaths);
  return {
    hasChanges,
    submoduleCount,
    issues,
    pathsDifferingFromIndex: differing.paths,
    pathsDifferingFromIndexCount: differing.count,
    pathsDifferingFromIndexTruncated: differing.truncated,
    pathsAbsentFromIndex: absent.paths,
    pathsAbsentFromIndexCount: absent.count,
    pathsAbsentFromIndexTruncated: absent.truncated,
    dirtySubmodulePaths: dirty.paths,
    dirtySubmodulePathsCount: dirty.count,
    dirtySubmodulePathsTruncated: dirty.truncated,
  };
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
    ["ls-files", "--stage", "-z", ...pathspec],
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

  const submodules = await hashTrackedSubmodules(
    hash,
    repoRoot,
    visitedRoots,
    indexEntries,
    deadlineAt,
    signal,
    excludePaths,
  );
  const issues = [...pathIssues, ...submodules.issues];
  const pathsDifferingFromIndex = createPathInventory();
  for (const rawPath of unstaged) addPath(pathsDifferingFromIndex, displayRawPath(rawPath));
  mergePathInventory(pathsDifferingFromIndex, {
    paths: submodules.pathsDifferingFromIndex,
    count: submodules.pathsDifferingFromIndexCount,
    truncated: submodules.pathsDifferingFromIndexTruncated,
  });
  const pathsAbsentFromIndex = createPathInventory();
  for (const rawPath of untracked) addPath(pathsAbsentFromIndex, displayRawPath(rawPath));
  mergePathInventory(pathsAbsentFromIndex, {
    paths: submodules.pathsAbsentFromIndex,
    count: submodules.pathsAbsentFromIndexCount,
    truncated: submodules.pathsAbsentFromIndexTruncated,
  });
  const dirtySubmoduleInventory = createPathInventory();
  mergePathInventory(dirtySubmoduleInventory, {
    paths: submodules.dirtySubmodulePaths,
    count: submodules.dirtySubmodulePathsCount,
    truncated: submodules.dirtySubmodulePathsTruncated,
  });
  const differing = finishPathInventory(pathsDifferingFromIndex);
  const absent = finishPathInventory(pathsAbsentFromIndex);
  const dirty = finishPathInventory(dirtySubmoduleInventory);
  const fingerprint = hash.digest("hex");
  const complete = issues.length === 0;

  return {
    scope: "working-tree",
    repoRoot,
    headOid,
    baseOid: null,
    mergeBaseOid: null,
    hasChanges: status.length > 0 || staged.length > 0 || submodules.hasChanges,
    submoduleCount: submodules.submoduleCount,
    complete,
    issues,
    excludePaths,
    fingerprint,
    pathInventoryComplete: complete
      && !differing.truncated
      && !absent.truncated
      && !dirty.truncated,
    pathInventoryLimits: PATH_INVENTORY_LIMITS,
    workingTreePathsDifferingFromIndexCount: differing.count,
    workingTreePathsDifferingFromIndexTruncated: differing.truncated,
    workingTreePathsAbsentFromIndexCount: absent.count,
    workingTreePathsAbsentFromIndexTruncated: absent.truncated,
    dirtySubmodulePathsCount: dirty.count,
    dirtySubmodulePathsTruncated: dirty.truncated,
    workingTreePathsDifferingFromIndex: differing.paths,
    workingTreePathsAbsentFromIndex: absent.paths,
    dirtySubmodulePaths: dirty.paths,
  };
}

async function branchFingerprint(
  repoRoot,
  headOid,
  baseOid,
  deadlineAt,
  signal = null,
  excludePaths = [],
  includeWorkingTree = false,
) {
  if (!headOid) {
    throw new Error("Branch scope requires HEAD to resolve to a commit; use working-tree scope for an unborn repository.");
  }
  const mergeBaseOid = await gitText(
    repoRoot,
    ["merge-base", headOid, baseOid],
    deadlineAt,
    signal,
  );
  const changedPaths = await runGit(repoRoot, [
    "diff",
    "--name-only",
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
    pathInventoryComplete: checkout.pathInventoryComplete,
    pathInventoryLimits: checkout.pathInventoryLimits,
    workingTreePathsDifferingFromIndexCount: checkout.workingTreePathsDifferingFromIndexCount,
    workingTreePathsDifferingFromIndexTruncated: checkout.workingTreePathsDifferingFromIndexTruncated,
    workingTreePathsAbsentFromIndexCount: checkout.workingTreePathsAbsentFromIndexCount,
    workingTreePathsAbsentFromIndexTruncated: checkout.workingTreePathsAbsentFromIndexTruncated,
    dirtySubmodulePathsCount: checkout.dirtySubmodulePathsCount,
    dirtySubmodulePathsTruncated: checkout.dirtySubmodulePathsTruncated,
    workingTreePathsDifferingFromIndex: checkout.workingTreePathsDifferingFromIndex,
    workingTreePathsAbsentFromIndex: checkout.workingTreePathsAbsentFromIndex,
    dirtySubmodulePaths: checkout.dirtySubmodulePaths,
  };
}

async function captureFingerprint(options) {
  if (options.includeWorkingTree && options.scope !== "branch") {
    throw new Error("--include-working-tree requires branch scope.");
  }
  const deadlineAt = Date.now() + (options.timeoutMs ?? DEFAULT_FINGERPRINT_TIMEOUT_MS);
  const repoRoot = await gitText(
    options.cwd,
    ["rev-parse", "--show-toplevel"],
    deadlineAt,
    options.signal,
  );
  const headOid = await resolveHeadOid(repoRoot, deadlineAt, options.signal);
  let baseOid = null;
  if (options.scope === "branch") {
    if (!headOid) {
      throw new Error("Branch scope requires HEAD to resolve to a commit; use working-tree scope for an unborn repository.");
    }
    baseOid = await gitText(repoRoot, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${options.base}^{commit}`,
    ], deadlineAt, options.signal);
  }
  const reviewIgnoreRevision = options.scope === "branch" ? baseOid : headOid;
  const exclusions = await resolveReviewExclusions({
    revision: reviewIgnoreRevision,
    explicitPaths: options.excludePaths,
    readFileAtRevision: (revision, filePath) => readFileAtRevision(
      repoRoot,
      revision,
      filePath,
      deadlineAt,
      options.signal,
    ),
  });
  const result = options.scope === "working-tree"
    ? await workingTreeFingerprint(
      repoRoot,
      headOid,
      new Set(),
      deadlineAt,
      options.signal,
      exclusions.excludePaths,
    )
    : await branchFingerprint(
      repoRoot,
      headOid,
      baseOid,
      deadlineAt,
      options.signal,
      exclusions.excludePaths,
      options.includeWorkingTree,
    );
  return { ...result, ...exclusions };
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
