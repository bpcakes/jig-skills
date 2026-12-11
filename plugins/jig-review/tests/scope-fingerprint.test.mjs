import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { assertScopeMatchesFingerprint } from "../skills/panel-review/scripts/adapter-runtime.mjs";
import { collectReviewContext, resolveScope } from "../skills/panel-review/scripts/review-context.mjs";
import { captureFingerprint, runGit as runFingerprintGit } from "../skills/panel-review/scripts/scope-fingerprint.mjs";

const fingerprintScript = fileURLToPath(new URL(
  "../skills/panel-review/scripts/scope-fingerprint.mjs",
  import.meta.url,
));

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function fingerprint(cwd, scope, base = null, excludePaths = []) {
  const args = [fingerprintScript, "--cwd", cwd, "--scope", scope];
  if (base) args.push("--base", base);
  for (const excludedPath of excludePaths) args.push("--exclude-path", excludedPath);
  return JSON.parse(execFileSync(process.execPath, args, {
    encoding: "utf8",
    maxBuffer: 2 * 1024 * 1024,
  }));
}

test("working-tree fingerprint honors committed .reviewignore and explicit exclusions", (t) => {
  const repo = makeRepository();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(path.join(repo, ".agent"));
  writeFileSync(path.join(repo, ".agent", "state.jsonl"), "baseline\n");
  writeFileSync(path.join(repo, ".reviewignore"), "# generated review state\n/.agent/\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "add review policy"]);

  writeFileSync(path.join(repo, ".agent", "state.jsonl"), "large ignored state\n");
  const policyResult = fingerprint(repo, "working-tree");
  assert.equal(policyResult.hasChanges, false);
  assert.equal(policyResult.complete, true);
  assert.deepEqual(policyResult.excludePaths, [".agent"]);
  assert.deepEqual(policyResult.reviewIgnorePaths, [".agent"]);
  assert.equal(policyResult.reviewIgnoreRevision, policyResult.headOid);

  writeFileSync(path.join(repo, "generated.log"), "ignored explicitly\n");
  const explicitResult = fingerprint(repo, "working-tree", null, ["generated.log", ".agent/"]);
  assert.equal(explicitResult.hasChanges, false);
  assert.deepEqual(explicitResult.excludePaths, [".agent", "generated.log"]);
  assert.deepEqual(explicitResult.explicitExcludePaths, [".agent", "generated.log"]);
  assert.notEqual(explicitResult.fingerprint, policyResult.fingerprint);
});

test("path inventories distinguish reserved UTF-8 names from raw-byte names", {
  skip: process.platform === "win32",
}, (t) => {
  const repo = makeRepository();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const reservedName = "raw-path:ff";
  const rawName = Buffer.from([0xff]);
  writeFileSync(path.join(repo, reservedName), "valid UTF-8 name\n");
  try {
    writeFileSync(
      Buffer.concat([Buffer.from(`${repo}${path.sep}`), rawName]),
      "non-UTF-8 name\n",
    );
  } catch (error) {
    if (["EILSEQ", "EINVAL", "ENOTSUP"].includes(error?.code)) {
      t.skip(`filesystem does not support raw-byte filenames: ${error.code}`);
      return;
    }
    throw error;
  }
  if (!readdirSync(repo, { encoding: "buffer" }).some((entry) => entry.equals(rawName))) {
    t.skip("filesystem did not preserve the raw-byte filename");
    return;
  }

  const result = fingerprint(repo, "working-tree");

  assert.equal(result.complete, true);
  assert.equal(result.pathInventoryComplete, true);
  assert.equal(result.workingTreePathsAbsentFromIndexCount, 2);
  assert.equal(result.workingTreePathsAbsentFromIndexTruncated, false);
  assert.deepEqual(result.workingTreePathsAbsentFromIndex, [
    "raw-path:ff",
    `utf8-path:${Buffer.from(reservedName).toString("hex")}`,
  ]);
});

test("path inventories cap serialized output and retain exact counts", (t) => {
  const repo = makeRepository();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  for (let index = 0; index < 300; index += 1) {
    const suffix = `${String(index).padStart(3, "0")}-${"x".repeat(200)}.txt`;
    writeFileSync(path.join(repo, `inventory-${suffix}`), "bounded\n");
  }

  const result = fingerprint(repo, "working-tree");
  const serialized = JSON.stringify(result, null, 2);

  assert.equal(result.complete, true);
  assert.equal(result.pathInventoryComplete, false);
  assert.deepEqual(result.pathInventoryLimits, {
    maxEntriesPerList: 256,
    maxJsonBytesPerList: 32 * 1024,
  });
  assert.equal(result.workingTreePathsAbsentFromIndexCount, 300);
  assert.equal(result.workingTreePathsAbsentFromIndexTruncated, true);
  assert.ok(result.workingTreePathsAbsentFromIndex.length < 300);
  assert.ok(Buffer.byteLength(serialized) < 40 * 1024, serialized.length);
  assert.ok(serialized.indexOf('"fingerprint"') < serialized.indexOf('"workingTreePathsAbsentFromIndex"'));
});

test("branch fingerprint uses base .reviewignore but still requires a fully clean checkout", (t) => {
  const repo = makeRepository();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(path.join(repo, ".agent"));
  writeFileSync(path.join(repo, ".agent", "state.jsonl"), "baseline\n");
  writeFileSync(path.join(repo, ".reviewignore"), ".agent/\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "add review policy"]);
  const base = git(repo, ["rev-parse", "HEAD"]);

  writeFileSync(path.join(repo, ".agent", "state.jsonl"), "branch-only ignored change\n");
  git(repo, ["add", ".agent/state.jsonl"]);
  git(repo, ["commit", "-qm", "update generated state"]);
  const ignoredOnly = fingerprint(repo, "branch", base);
  assert.equal(ignoredOnly.hasChanges, false);
  assert.equal(ignoredOnly.checkoutClean, true);
  assert.equal(ignoredOnly.reviewIgnoreRevision, base);

  writeFileSync(path.join(repo, ".agent", "state.jsonl"), "dirty checkout\n");
  const dirty = fingerprint(repo, "branch", base);
  assert.equal(dirty.hasChanges, false);
  assert.equal(dirty.checkoutClean, false);
});

test("a branch cannot activate a new .reviewignore rule from its own diff", (t) => {
  const repo = makeRepository();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const base = git(repo, ["rev-parse", "HEAD"]);
  mkdirSync(path.join(repo, "generated"));
  writeFileSync(path.join(repo, "generated", "result.txt"), "must remain visible\n");
  writeFileSync(path.join(repo, ".reviewignore"), "generated/\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "try to hide branch files"]);

  const result = fingerprint(repo, "branch", base);
  assert.equal(result.hasChanges, true);
  assert.deepEqual(result.excludePaths, []);
  assert.equal(result.reviewIgnoreRevision, null);
});

function makeRepository() {
  const repo = mkdtempSync(path.join(os.tmpdir(), "jig-scope-fingerprint-"));
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.name", "Fingerprint Test"]);
  git(repo, ["config", "user.email", "fingerprint@example.invalid"]);
  writeFileSync(path.join(repo, "tracked.txt"), "initial\n");
  git(repo, ["add", "tracked.txt"]);
  git(repo, ["commit", "-qm", "initial"]);
  return repo;
}

function makeRepositoryWithSubmodule(t) {
  const repo = makeRepository();
  const source = makeRepository();
  t.after(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(source, { recursive: true, force: true });
  });
  git(repo, [
    "-c",
    "protocol.file.allow=always",
    "submodule",
    "add",
    "-q",
    "--name",
    "example-dependency",
    source,
    "vendor/example",
  ]);
  git(repo, ["commit", "-qam", "add submodule"]);
  return { repo, submodule: path.join(repo, "vendor/example") };
}

test("branch fingerprint includes mutable checkout state", (t) => {
  const repo = makeRepository();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const base = git(repo, ["rev-parse", "HEAD"]);
  writeFileSync(path.join(repo, "tracked.txt"), "committed change\n");
  git(repo, ["add", "tracked.txt"]);
  git(repo, ["commit", "-qm", "branch change"]);

  const clean = fingerprint(repo, "branch", base);
  assert.equal(clean.checkoutClean, true);
  assert.equal(clean.complete, true);

  writeFileSync(path.join(repo, "tracked.txt"), "mutable checkout change\n");
  const dirty = fingerprint(repo, "branch", base);
  assert.equal(dirty.checkoutClean, false);
  assert.notEqual(dirty.fingerprint, clean.fingerprint);
});

test("unavailable initialized submodules are recorded instead of aborting", (t) => {
  const repo = makeRepository();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const gitlinkOid = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-index", "--add", "--cacheinfo", `160000,${gitlinkOid},vendor/broken`]);
  git(repo, ["commit", "-qm", "add broken submodule entry"]);
  mkdirSync(path.join(repo, "vendor", "broken"), { recursive: true });
  writeFileSync(path.join(repo, "vendor", "broken", ".git"), "gitdir: missing\n");

  const result = fingerprint(repo, "working-tree");
  assert.equal(result.hasChanges, true);
  assert.equal(result.complete, false);
  assert.equal(result.pathInventoryComplete, false);
  assert.equal(result.dirtySubmodulePathsCount, 0);
  assert.deepEqual(result.issues, [
    { path: "vendor/broken", reason: "submodule-unavailable" },
  ]);
});

test("non-directory gitlink paths make fingerprint coverage incomplete", async (t) => {
  for (const kind of ["file", "symlink"]) {
    await t.test(kind, (subtest) => {
      const { repo, submodule } = makeRepositoryWithSubmodule(subtest);
      rmSync(submodule, { recursive: true, force: true });
      if (kind === "file") writeFileSync(submodule, "not a submodule\n");
      else symlinkSync(path.join(repo, "tracked.txt"), submodule);

      const result = fingerprint(repo, "working-tree");

      assert.equal(result.hasChanges, true);
      assert.equal(result.complete, false);
      assert.equal(result.pathInventoryComplete, false);
      assert.equal(result.dirtySubmodulePathsCount, 0);
      assert.deepEqual(result.issues, [
        { path: "vendor/example", reason: "submodule-path-not-directory" },
      ]);
    });
  }
});

test("missing registered submodule worktrees make fingerprint coverage incomplete", (t) => {
  const { repo, submodule } = makeRepositoryWithSubmodule(t);
  rmSync(submodule, { recursive: true, force: true });

  const result = fingerprint(repo, "working-tree");

  assert.equal(result.hasChanges, true);
  assert.equal(result.complete, false);
  assert.equal(result.pathInventoryComplete, false);
  assert.equal(result.dirtySubmodulePathsCount, 0);
  assert.deepEqual(result.issues, [
    { path: "vendor/example", reason: "registered-submodule-worktree-missing" },
  ]);
});

test("absent deinitialized submodule worktrees remain complete and unchanged", (t) => {
  const { repo, submodule } = makeRepositoryWithSubmodule(t);
  git(repo, ["submodule", "--quiet", "deinit", "--force", "--", "vendor/example"]);
  rmSync(submodule, { recursive: true, force: true });

  const result = fingerprint(repo, "working-tree");

  assert.equal(result.hasChanges, false);
  assert.equal(result.complete, true);
  assert.deepEqual(result.issues, []);
});

test("working-tree fingerprint supports an unborn HEAD", (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), "jig-scope-unborn-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  git(repo, ["init", "-q"]);
  writeFileSync(path.join(repo, "first.txt"), "first revision\n");
  git(repo, ["add", "first.txt"]);

  const result = fingerprint(repo, "working-tree");

  assert.equal(result.headOid, null);
  assert.equal(result.hasChanges, true);
  assert.equal(result.complete, true);
  assert.match(result.fingerprint, /^[0-9a-f]{64}$/);
});

test("untracked nested repositories make fingerprint coverage incomplete", (t) => {
  const repo = makeRepository();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const nested = path.join(repo, "nested");
  mkdirSync(nested);
  git(nested, ["init", "-q"]);
  writeFileSync(path.join(nested, "inside.txt"), "nested content\n");

  const result = fingerprint(repo, "working-tree");

  assert.equal(result.complete, false);
  assert.deepEqual(result.issues, [
    { path: "nested/", reason: "untracked-directory" },
  ]);
});

test("unreadable untracked files degrade fingerprint coverage", {
  skip: process.getuid?.() === 0,
}, (t) => {
  const repo = makeRepository();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const unreadable = path.join(repo, "unreadable.txt");
  writeFileSync(unreadable, "hidden\n");
  chmodSync(unreadable, 0o000);

  const result = fingerprint(repo, "working-tree");
  const repeated = fingerprint(repo, "working-tree");

  assert.equal(result.complete, false);
  assert.deepEqual(result.issues, [
    { path: "unreadable.txt", reason: "unreadable" },
  ]);
  assert.equal(repeated.fingerprint, result.fingerprint);
});

test("fingerprint deadline exits with timeout status", (t) => {
  const repo = makeRepository();
  t.after(() => rmSync(repo, { recursive: true, force: true }));

  assert.throws(
    () => execFileSync(process.execPath, [
      fingerprintScript,
      "--cwd",
      repo,
      "--scope",
      "working-tree",
      "--timeout-ms",
      "1",
    ], { encoding: "utf8", stdio: "pipe" }),
    (error) => error.status === 124,
  );
});

test("fingerprint Git capture rejects stdout that never reaches end", async (t) => {
  const repo = makeRepository();
  const temporaryDirectory = mkdtempSync(path.join(os.tmpdir(), "jig-fingerprint-stdio-"));
  t.after(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(temporaryDirectory, { recursive: true, force: true });
  });
  const helperPath = path.join(temporaryDirectory, "hold-stdout.mjs");
  const pidPath = path.join(temporaryDirectory, "pid.txt");
  writeFileSync(helperPath, [
    'import { spawn } from "node:child_process";',
    'import { writeFileSync } from "node:fs";',
    "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {",
    "  detached: true,",
    "  stdio: ['ignore', 1, 2],",
    "});",
    "writeFileSync(process.argv[2], String(child.pid));",
    "child.unref();",
    "",
  ].join("\n"));
  const alias = `alias.hold=!${JSON.stringify(process.execPath)} ${JSON.stringify(helperPath)} ${JSON.stringify(pidPath)}`;

  await assert.rejects(
    runFingerprintGit(repo, ["-c", alias, "hold"], Date.now() + 5_000),
    (error) => error.outputIncomplete === true && error.outputLimit == null,
  );

  assert.equal(existsSync(pidPath), true);
  const escapedPid = Number(readFileSync(pidPath, "utf8"));
  t.after(() => {
    try {
      process.kill(escapedPid, "SIGKILL");
    } catch {
      // The process may already have exited.
    }
  });
});

// The timeout only bounds a regression: the capture would then never settle.
test("cancellation or a deadline that arrives while a file is hashed fails the capture with that reason", { timeout: 60_000 }, async (t) => {
  const repo = makeRepository();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFileSync(path.join(repo, "untracked.bin"), Buffer.alloc(4 * 1024 * 1024, 1));
  const original = { createReadStream: fs.createReadStream, now: Date.now };
  const restore = () => {
    fs.createReadStream = original.createReadStream;
    Date.now = original.now;
    syncBuiltinESMExports();
  };
  t.after(restore);
  // Runs `interrupt` as soon as the capture has opened a file to hash.
  const duringHashing = (interrupt) => {
    fs.createReadStream = (...args) => {
      const stream = original.createReadStream(...args);
      queueMicrotask(interrupt);
      return stream;
    };
    syncBuiltinESMExports();
  };

  const controller = new AbortController();
  const cancelled = Object.assign(new Error("capture cancelled by the test"), { cancelled: true });
  duringHashing(() => controller.abort(cancelled));
  await assert.rejects(
    captureFingerprint({ cwd: repo, scope: "working-tree", signal: controller.signal }),
    (error) => error === cancelled,
  );
  restore();

  duringHashing(() => { Date.now = () => original.now() + 60 * 60 * 1000; });
  await assert.rejects(
    captureFingerprint({ cwd: repo, scope: "working-tree" }),
    { timedOut: true, message: "fingerprint file hashing exceeded its deadline" },
  );
  restore();
  // The repository is captured normally once nothing interrupts it.
  assert.equal((await captureFingerprint({ cwd: repo, scope: "working-tree" })).complete, true);
});

test("frozen abort reasons and already-aborted signals with elapsed deadlines reject with the caller reason", async (t) => {
  const repo = makeRepository();
  t.after(() => rmSync(repo, { recursive: true, force: true }));

  const preAborted = new AbortController();
  const frozenPre = Object.freeze(new Error("already cancelled"));
  preAborted.abort(frozenPre);
  await assert.rejects(
    runFingerprintGit(repo, ["status"], Date.now() - 1_000, preAborted.signal),
    (error) => error === frozenPre,
  );

  const inFlight = new AbortController();
  const frozenLive = Object.freeze(new Error("cancelled in flight"));
  const helperPath = path.join(repo, "sleep.cjs");
  writeFileSync(helperPath, "setInterval(() => {}, 1000);\n");
  const alias = `alias.wait=!${JSON.stringify(process.execPath)} ${JSON.stringify(helperPath)}`;
  setTimeout(() => inFlight.abort(frozenLive), 50);
  await assert.rejects(
    runFingerprintGit(repo, ["-c", alias, "wait"], Date.now() + 5_000, inFlight.signal),
    (error) => error === frozenLive,
  );
});

test("repository directory name with a trailing space is preserved during capture", async (t) => {
  const parent = mkdtempSync(path.join(os.tmpdir(), "jig-trailing-space-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const repo = path.join(parent, "repo ");
  mkdirSync(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.name", "Test User"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  writeFileSync(path.join(repo, "a.txt"), "1\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-q", "-m", "initial"]);
  const capture = await captureFingerprint({ cwd: repo, scope: "working-tree" });
  assert.equal(capture.complete, true);
  assert.equal(path.basename(capture.repoRoot), "repo ");
});

test("direct capture rejects invalid scope, preserves plain abort reasons, and handles symlink/ENOTDIR gitlink ancestors", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "jig-fp-edge-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  const outside = path.join(root, "outside");
  mkdirSync(repo); mkdirSync(outside);
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.name", "Test"]); git(repo, ["config", "user.email", "t@e.invalid"]);
  writeFileSync(path.join(repo, "a.txt"), "1\n");
  git(repo, ["add", "."]); git(repo, ["commit", "-qm", "init"]);
  const head = git(repo, ["rev-parse", "HEAD"]);

  await assert.rejects(
    captureFingerprint({ cwd: repo, scope: "auto", base: "HEAD" }),
    /--scope must be working-tree or branch/,
  );
  await assert.rejects(
    captureFingerprint({ cwd: repo, scope: "branch" }),
    /Branch scope requires --base/,
  );
  await assert.rejects(
    captureFingerprint({ cwd: repo, scope: "branch", base: "HEAD", includeWorkingTree: "false" }),
    /--include-working-tree must be a boolean/,
  );

  // Plain Error abort reason propagates by identity, and a non-Error string abort normalizes to cancelled Error.
  writeFileSync(path.join(repo, "blob.bin"), Buffer.alloc(1024 * 1024, 2));
  const originalCreateReadStream = fs.createReadStream;
  const plainController = new AbortController();
  const plainReason = new Error("plain caller abort");
  fs.createReadStream = (...args) => {
    const stream = originalCreateReadStream(...args);
    queueMicrotask(() => plainController.abort(plainReason));
    return stream;
  };
  syncBuiltinESMExports();
  t.after(() => { fs.createReadStream = originalCreateReadStream; syncBuiltinESMExports(); });
  await assert.rejects(
    captureFingerprint({ cwd: repo, scope: "working-tree", signal: plainController.signal }),
    (error) => error === plainReason,
  );
  const stringController = new AbortController();
  fs.createReadStream = (...args) => {
    const stream = originalCreateReadStream(...args);
    queueMicrotask(() => stringController.abort("stop"));
    return stream;
  };
  syncBuiltinESMExports();
  await assert.rejects(
    captureFingerprint({ cwd: repo, scope: "working-tree", signal: stringController.signal }),
    (error) => error instanceof Error && error.cancelled === true,
  );
  fs.createReadStream = originalCreateReadStream;
  syncBuiltinESMExports();
  rmSync(path.join(repo, "blob.bin"));

  // Multi-component symlink ancestor records submodule-symlink-ancestor without traversing outside.
  const extSub = path.join(outside, "b", "sub");
  mkdirSync(extSub, { recursive: true });
  git(extSub, ["init", "-q", "-b", "main"]);
  git(extSub, ["config", "user.name", "Test"]); git(extSub, ["config", "user.email", "t@e.invalid"]);
  writeFileSync(path.join(extSub, "secret.txt"), "x\n");
  git(extSub, ["add", "."]); git(extSub, ["commit", "-qm", "ext"]);
  writeFileSync(path.join(extSub, "outside-untracked.txt"), "must-not-appear\n");
  git(repo, ["update-index", "--add", "--cacheinfo", `160000,${git(extSub, ["rev-parse", "HEAD"])},a/b/sub`]);
  symlinkSync(outside, path.join(repo, "a"));
  const viaSymlink = await captureFingerprint({ cwd: repo, scope: "working-tree" });
  assert.equal(viaSymlink.complete, false);
  assert.equal(viaSymlink.submoduleCount, 0);
  assert.deepEqual(viaSymlink.dirtySubmodulePaths, []);
  assert.ok(!viaSymlink.workingTreePathsAbsentFromIndex.some((entry) => entry.includes("outside-untracked")));
  assert.ok(viaSymlink.issues.some((issue) => issue.path === "a/b/sub" && issue.reason === "submodule-symlink-ancestor"));

  // Non-directory ancestor (ENOTDIR) records submodule-path-not-directory instead of throwing.
  rmSync(path.join(repo, "a"));
  writeFileSync(path.join(repo, "a"), "regular-file\n");
  git(repo, ["update-index", "--add", "--cacheinfo", `160000,${head},a/b/sub`]);
  const viaFile = await captureFingerprint({ cwd: repo, scope: "working-tree" });
  assert.equal(viaFile.complete, false);
  assert.ok(viaFile.issues.some((issue) => issue.path === "a/b/sub" && issue.reason === "submodule-path-not-directory"));

  // Unreadable ancestor (EACCES) records submodule-unreadable instead of aborting capture (non-root only).
  if (typeof process.getuid === "function" && process.getuid() !== 0) {
    rmSync(path.join(repo, "a"));
    mkdirSync(path.join(repo, "a", "b"), { recursive: true });
    chmodSync(path.join(repo, "a"), 0o000);
    t.after(() => { try { chmodSync(path.join(repo, "a"), 0o700); } catch {} });
    const unreadable = await captureFingerprint({ cwd: repo, scope: "working-tree" });
    chmodSync(path.join(repo, "a"), 0o700);
    assert.equal(unreadable.complete, false);
    assert.ok(unreadable.issues.some((issue) => issue.path === "a/b/sub" && issue.reason === "submodule-unreadable"));
  }
});

test("ordinary tracked files never follow symlink ancestors and handle dir-to-file replacement cleanly", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "jig-fp-symfile-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  const outside = path.join(root, "outside");
  mkdirSync(path.join(repo, "dir"), { recursive: true });
  mkdirSync(outside);
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.name", "Test"]); git(repo, ["config", "user.email", "t@e.invalid"]);
  writeFileSync(path.join(repo, "dir", "file.txt"), "tracked\n");
  git(repo, ["add", "."]); git(repo, ["commit", "-qm", "init"]);

  // Replace tracked dir with a symlink pointing outside; outside/file.txt bytes must not affect the fingerprint.
  writeFileSync(path.join(outside, "file.txt"), "secret-v1\n");
  rmSync(path.join(repo, "dir"), { recursive: true, force: true });
  symlinkSync(outside, path.join(repo, "dir"));
  const first = await captureFingerprint({ cwd: repo, scope: "working-tree" });
  assert.equal(first.complete, true);
  writeFileSync(path.join(outside, "file.txt"), "secret-v2-different-length\n");
  const second = await captureFingerprint({ cwd: repo, scope: "working-tree" });
  assert.equal(second.complete, true);
  assert.equal(second.fingerprint, first.fingerprint);

  // Replace dir with a regular file (ENOTDIR on dir/file.txt) — still complete.
  rmSync(path.join(repo, "dir"));
  writeFileSync(path.join(repo, "dir"), "now-a-file\n");
  const replaced = await captureFingerprint({ cwd: repo, scope: "working-tree" });
  assert.equal(replaced.complete, true);
  assert.equal(replaced.hasChanges, true);
});

test("assume-unchanged and skip-worktree edits are detected while absent sparse entries stay clean", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "jig-fp-flags-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  mkdirSync(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.name", "Test"]); git(repo, ["config", "user.email", "t@e.invalid"]);
  writeFileSync(path.join(repo, "assumed.txt"), "one\n");
  writeFileSync(path.join(repo, "sparse.txt"), "two\n");
  git(repo, ["add", "."]); git(repo, ["commit", "-qm", "init"]);
  const base = git(repo, ["rev-parse", "HEAD"]);

  // Clean assume-unchanged and absent skip-worktree remain clean and complete.
  git(repo, ["update-index", "--assume-unchanged", "assumed.txt"]);
  git(repo, ["update-index", "--skip-worktree", "sparse.txt"]);
  rmSync(path.join(repo, "sparse.txt"));
  const clean = await captureFingerprint({ cwd: repo, scope: "branch", base });
  assert.equal(clean.complete, true);
  assert.equal(clean.checkoutClean, true);

  // Editing an assume-unchanged file changes the fingerprint and marks the checkout dirty for committed-only branch scope.
  const cleanScope = await resolveScope({ cwd: repo, scope: "branch", base });
  writeFileSync(path.join(repo, "assumed.txt"), "hidden-edit\n");
  const dirtyAssumed = await captureFingerprint({ cwd: repo, scope: "branch", base });
  assert.equal(dirtyAssumed.complete, true);
  assert.equal(dirtyAssumed.checkoutClean, false);
  assert.notEqual(dirtyAssumed.fingerprint, clean.fingerprint);
  assert.throws(() => assertScopeMatchesFingerprint(cleanScope, dirtyAssumed), /clean checkout/);

  // Restoring assumed.txt and placing a modified skip-worktree file on disk is also detected.
  writeFileSync(path.join(repo, "assumed.txt"), "one\n");
  writeFileSync(path.join(repo, "sparse.txt"), "hidden-sparse-edit\n");
  const dirtySparse = await captureFingerprint({ cwd: repo, scope: "branch", base });
  assert.equal(dirtySparse.complete, true);
  assert.equal(dirtySparse.checkoutClean, false);
  assert.notEqual(dirtySparse.fingerprint, clean.fingerprint);
  assert.throws(() => assertScopeMatchesFingerprint(cleanScope, dirtySparse), /clean checkout/);
});

test("capped submodule inventory sort, submodule abort propagation, diff.ignoreSubmodules=all, and branch error precedence", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "jig-fp-sub-edge-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = path.join(root, "remote");
  const repo = path.join(root, "repo");
  mkdirSync(remote); mkdirSync(repo);
  git(remote, ["init", "-q", "-b", "main"]);
  git(remote, ["config", "user.name", "Test"]); git(remote, ["config", "user.email", "t@e.invalid"]);
  writeFileSync(path.join(remote, "f.txt"), "v1\n");
  git(remote, ["add", "."]); git(remote, ["commit", "-qm", "v1"]);

  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.name", "Test"]); git(repo, ["config", "user.email", "t@e.invalid"]);
  git(repo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", remote, "m"]);
  git(repo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", remote, "m-1"]);
  git(repo, ["commit", "-qm", "add submodules"]);
  const base = git(repo, ["rev-parse", "HEAD"]);

  // Committed gitlink-only change is still visible even with diff.ignoreSubmodules=all.
  git(path.join(repo, "m"), ["config", "user.name", "Test"]);
  git(path.join(repo, "m"), ["config", "user.email", "t@e.invalid"]);
  writeFileSync(path.join(repo, "m", "f.txt"), "v2\n");
  git(path.join(repo, "m"), ["add", "."]);
  git(path.join(repo, "m"), ["commit", "-qm", "v2"]);
  git(repo, ["add", "m"]);
  git(repo, ["commit", "-qm", "bump m"]);
  git(repo, ["config", "diff.ignoreSubmodules", "all"]);
  const branchFp = await captureFingerprint({ cwd: repo, scope: "branch", base });
  assert.equal(branchFp.hasChanges, true);
  const branchScope = await resolveScope({ cwd: repo, scope: "branch", base });
  const branchCtx = await collectReviewContext(branchScope);
  assert.match(branchCtx.text, /^M\tm$/m);

  // Hidden dirty submodule (submodule.<name>.ignore=dirty): resolveScope passes, captureFingerprint sets checkoutClean:false, and assertScopeMatchesFingerprint refuses it.
  git(repo, ["config", "submodule.m.ignore", "dirty"]);
  writeFileSync(path.join(repo, "m", "f.txt"), "dirty-hidden\n");
  const hiddenScope = await resolveScope({ cwd: repo, scope: "branch", base });
  const hiddenFp = await captureFingerprint({ cwd: repo, scope: "branch", base });
  assert.equal(hiddenFp.complete, true);
  assert.equal(hiddenFp.checkoutClean, false);
  assert.throws(() => assertScopeMatchesFingerprint(hiddenScope, hiddenFp), /clean checkout/);
  git(path.join(repo, "m"), ["checkout", "--", "f.txt"]);
  git(repo, ["config", "--unset", "submodule.m.ignore"]);

  // Plain Error abort during hashing inside a submodule propagates by identity.
  writeFileSync(path.join(repo, "m-1", "big.bin"), Buffer.alloc(1024 * 1024, 3));
  const originalCreateReadStream = fs.createReadStream;
  const subController = new AbortController();
  const subReason = new Error("submodule plain abort");
  fs.createReadStream = (filePath, ...rest) => {
    const stream = originalCreateReadStream(filePath, ...rest);
    if (String(filePath).includes("big.bin")) queueMicrotask(() => subController.abort(subReason));
    return stream;
  };
  syncBuiltinESMExports();
  t.after(() => { fs.createReadStream = originalCreateReadStream; syncBuiltinESMExports(); });
  await assert.rejects(
    captureFingerprint({ cwd: repo, scope: "working-tree", signal: subController.signal }),
    (error) => error === subReason,
  );
  fs.createReadStream = originalCreateReadStream;
  syncBuiltinESMExports();
  rmSync(path.join(repo, "m-1", "big.bin"));

  // Restored capped inventory sort: 255 root files + m/a and m-1/a -> m-1/a sorts before m/a and takes slot 256.
  for (let i = 0; i < 255; i += 1) writeFileSync(path.join(repo, `r${String(i).padStart(3, "0")}.txt`), "x\n");
  writeFileSync(path.join(repo, "m", "a"), "x\n");
  writeFileSync(path.join(repo, "m-1", "a"), "x\n");
  const capped = await captureFingerprint({ cwd: repo, scope: "working-tree" });
  assert.equal(capped.workingTreePathsAbsentFromIndexCount, 257);
  assert.equal(capped.workingTreePathsAbsentFromIndexTruncated, true);
  assert.equal(capped.workingTreePathsAbsentFromIndex.length, 256);
  assert.ok(capped.workingTreePathsAbsentFromIndex.includes("m-1/a"));
  assert.ok(!capped.workingTreePathsAbsentFromIndex.includes("m/a"));

  // Branch error precedence: unrelated histories + malformed base .reviewignore.
  const precRepo = path.join(root, "prec");
  mkdirSync(precRepo);
  git(precRepo, ["init", "-q", "-b", "main"]);
  git(precRepo, ["config", "user.name", "Test"]); git(precRepo, ["config", "user.email", "t@e.invalid"]);
  writeFileSync(path.join(precRepo, ".reviewignore"), "*.tmp\n");
  git(precRepo, ["add", "."]); git(precRepo, ["commit", "-qm", "bad policy"]);
  const unrelatedBase = git(precRepo, ["rev-parse", "HEAD"]);
  git(precRepo, ["checkout", "--orphan", "other", "-q"]);
  git(precRepo, ["rm", "-rfq", "."]);
  writeFileSync(path.join(precRepo, "clean.txt"), "ok\n");
  git(precRepo, ["add", "."]); git(precRepo, ["commit", "-qm", "orphan"]);
  await assert.rejects(
    captureFingerprint({ cwd: precRepo, scope: "branch", base: unrelatedBase }),
    /glob patterns and backslashes are not supported/,
  );
  await assert.rejects(
    resolveScope({ cwd: precRepo, scope: "branch", base: unrelatedBase }),
    (error) => error.exitCode === 1 && /git exited with 1/.test(error.message),
  );
});
