import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, opendirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { streamFile, withFileContent } from "./file-content.mjs";
import { isBlobStagingLink } from "./storage-budget.mjs";
// V19 separates scope deferrals from low-value findings in the triage
// contract, including the treatment of upheld pre-existing defects.
// Older runs retain their original frozen instructions and controller.
export const RUN_VERSION = 19;

const canonical = value => value && typeof value === "object" && !Array.isArray(value)
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
  : Array.isArray(value) ? value.map(canonical) : value;
export const hash = value => createHash("sha256").update(typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(canonical(value))).digest("hex");
export const contentHash = files => hash(Object.fromEntries(Object.entries(files).filter(([, value]) => value !== null)));
export const dictionary = value => Object.assign(Object.create(null), value);
export const readJSON = file => JSON.parse(readFileSync(file, "utf8"));

function blobDirectory(directory) {
  const blobs = path.join(directory, "blobs");
  const folder = lstatSync(blobs, { throwIfNoEntry: false });
  if (!folder) mkdirSync(blobs, { recursive: true, mode: 0o700 });
  if (!(folder ?? lstatSync(blobs)).isDirectory()) throw new Error("Invalid blob directory.");
  return blobs;
}
function syncBlobDirectory(blobs) {
  const fd = openSync(blobs, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
function removeStagingLink(file) {
  try { unlinkSync(file); }
  catch (error) { if (error.code !== "ENOENT") throw error; } // Another publisher finished first.
}
function stagingLinks(blobs) {
  // Collect only staging names linked to their digest before the sync.
  // A concurrent writer may still be filling any other temporary.
  const pending = [];
  const entries = opendirSync(blobs);
  try {
    for (let entry; (entry = entries.readSync());) {
      if (!entry.name.endsWith(".tmp")) continue;
      const file = path.join(blobs, entry.name);
      if (isBlobStagingLink(file)) pending.push(file);
    }
  } finally { entries.closeSync(); }
  return pending;
}

// Each locked controller operation loads a fresh run object. A prior v19
// writer could have stopped between rename and directory sync, leaving a
// single-link digest outside the checkpoint. Only trust the saved baseline
// until a directory sync in this operation covers all earlier publications.
const committed = new WeakMap();
const directorySynced = new WeakSet();
const linksChecked = new WeakSet();
function inBaseline(run, digest) {
  let known = committed.get(run);
  if (!known) {
    known = new Set();
    for (const entry of Object.values(run.expected.files)) if (entry) known.add(entry.blob);
    for (const repo of Object.values(run.expected.repositories)) {
      for (const value of Object.values(repo.comparison)) if (typeof value === "string") known.add(value);
    }
    committed.set(run, known);
  }
  return known.has(digest);
}
export class BlobRecoveryError extends Error {}
// A run can retry a failed sync or staging cleanup from its last checkpoint.
// A path-only store has no checkpoint, so its caller gets the original error.
const recoveryError = (run, error) => run ? new BlobRecoveryError(error.message, { cause: error }) : error;

function finishBlobPublications(blobs, { run, scan, linked = [], forceSync }) {
  try {
    const pending = scan ? stagingLinks(blobs) : linked;
    if (forceSync || linked.length || pending.length) {
      syncBlobDirectory(blobs);
      for (const file of pending) removeStagingLink(file);
      if (run) directorySynced.add(run);
    }
    // The controller lock excludes other publishers for this operation. An
    // empty scan says nothing about the durability of older v19 entries.
    if (run && scan) linksChecked.add(run);
  } catch (error) { throw recoveryError(run, error); }
}

// Keep the original write descriptors through fsync. Closing and reopening
// a file can lose a writeback error. Only synced files get digest names.
export class BlobCapture {
  staged = new Set();
  pending = [];
  linked = [];
  scan = false;
  forceSync = false;
  constructor(store) {
    this.run = typeof store === "string" ? null : store;
    this.blobs = blobDirectory(this.run ? store.directory : store);
  }
  get full() { return this.pending.length >= 16; }
  *flush() {
    if (!this.pending.length) return;
    try { yield this.pending.map(file => file.fd); }
    catch (error) { throw recoveryError(this.run, error); }
    while (this.pending.length) {
      const { fd, temporary, install } = this.pending.pop();
      let linked = false;
      try {
        closeSync(fd);
        linked = install();
        if (linked) this.linked.push(temporary);
      } finally { if (!linked) removeStagingLink(temporary); }
    }
  }
  finish() {
    finishBlobPublications(this.blobs, this);
    this.linked.length = 0;
  }
  discardPending() {
    // An aborted traversal may leave linked batches after a clean scan.
    // A retry under this same lock must rediscover those staging links.
    if (this.linked.length) linksChecked.delete(this.run);
    // Copies are pending here only while an earlier failure unwinds. Keep that
    // failure, since it decides whether the controller retries. A private copy
    // left behind is never used as a blob.
    for (const { fd, temporary } of this.pending) {
      try { closeSync(fd); } catch {}
      try { removeStagingLink(temporary); } catch {}
    }
  }
}

function publishBlob(store, digest, size, write) {
  const capture = store instanceof BlobCapture ? store : null;
  if (capture?.staged.has(digest)) return;
  const run = capture ? capture.run : (typeof store === "string" ? null : store);
  const blobs = capture?.blobs ?? blobDirectory(run ? run.directory : store);
  const destination = path.join(blobs, digest);
  const present = () => {
    const stat = lstatSync(destination, { throwIfNoEntry: false });
    if (!stat) return false;
    if (!stat.isFile() || stat.size !== size) throw new Error("Saved content changed.");
    // A backup can also hold a hard link. Only matching staging names need
    // recovery. Unlocked callers must check afresh for concurrent publications.
    const scan = stat.nlink > 1 && !linksChecked.has(run);
    const saved = run && (capture || !directorySynced.has(run)) && inBaseline(run, digest);
    const forceSync = run && !saved && !directorySynced.has(run);
    if (capture) {
      // Check uncommitted leftovers before adoption, including same-size
      // damage. Saved blobs are still verified on read or copy.
      if (!saved && streamFile(destination, { expectedStat: stat }).blob !== digest) throw new Error("Saved content changed.");
      capture.scan ||= scan;
      if (forceSync) capture.forceSync = true;
    } else if (scan || forceSync) finishBlobPublications(blobs, { run, scan, forceSync });
    return true;
  };
  if (present()) return;
  const temporary = path.join(blobs, `${digest}.${randomUUID()}.tmp`);
  const install = () => {
    // Install only a complete, synced inode. A concurrent winner owns its
    // name permanently, even if a reader already has that inode open.
    try { linkSync(temporary, destination); }
    catch (error) {
      if (error.code !== "EEXIST") throw error;
      // The winner appeared after our lookup. A prior scan cannot cover it.
      linksChecked.delete(run);
      if (!present()) throw error;
      return false;
    }
    return true;
  };
  const fd = openSync(temporary, "wx", 0o600);
  if (capture) {
    capture.pending.push({ fd, temporary, install });
    write(fd);
    capture.staged.add(digest);
    return;
  }
  let published = false;
  try {
    try { write(fd); fsyncSync(fd); } finally { closeSync(fd); }
    published = install();
  } finally { if (!published) unlinkSync(temporary); }
  // Keep the second link as a recovery signal until the directory sync succeeds.
  // Ordinary hits can then use the link count from the existing stat check.
  if (published) finishBlobPublications(blobs, { run, linked: [temporary] });
}
export function storeBlob(store, bytes) {
  const digest = hash(bytes);
  publishBlob(store, digest, Buffer.byteLength(bytes), fd => writeFileSync(fd, bytes));
  return digest;
}
export function storeFile(store, file, options = {}) {
  return withFileContent(file, (stream, size) => {
    const value = stream();
    publishBlob(store, value.blob, size, fd => {
      if (stream(fd).blob !== value.blob) throw new Error(`File changed between reads: ${file}`);
    });
    return value;
  }, options);
}
export function copyBlob(directory, digest, destination) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid content reference.");
  const value = streamFile(path.join(directory, "blobs", digest), { destination });
  if (value.blob !== digest) throw new Error("Saved content changed.");
}
export function readBlob(directory, digest) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid content reference.");
  const bytes = readFileSync(path.join(directory, "blobs", digest));
  if (hash(bytes) !== digest) throw new Error("Saved content changed.");
  return bytes;
}
export function atomic(file, value) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, "wx", 0o600);
  try { writeFileSync(fd, value); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temporary, file);
  const parent = openSync(path.dirname(file), "r");
  try { fsyncSync(parent); } finally { closeSync(parent); }
}
const formattedJSON = value => `${JSON.stringify(value, null, 2)}\n`;
export const json = (file, value) => atomic(file, formattedJSON(value));

// Only for repeatable projections under the controller lock. Check the actual
// private file so a missing, stale or damaged projection is repaired on resume.
export function jsonIfChanged(file, value) {
  const text = formattedJSON(value);
  try {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat?.isFile() && stat.nlink === 1 && (stat.mode & 0o7777) === 0o600 &&
        stat.size === Buffer.byteLength(text) && streamFile(file, { expectedStat: stat }).blob === hash(text)) return;
  } catch {
    // An ACL can deny reads while the parent directory still allows replacement.
    // Only the comparison is optional. Propagate any failure to publish below.
  }
  atomic(file, text);
}
// Large immutable snapshots stay outside hot workflow state. On resume they
// are lazy: polling a pending job need not read or parse any file inventory.
const manifestFields = { original: true, expected: true, preservationBaseline: true, sourceChanges: true, reconciledPaths: true, importedReview: true, pending: { before: true, metadata: true }, reviewQueue: { "*": { before: true, metadata: true } },
  retainedCheckout: { before: true, metadata: true },
  candidate: { files: true }, failedCandidate: { files: true }, appliedCandidate: { files: true },
  validationCycle: { files: true, metadata: true }, apply: { source: true } };
const references = new WeakMap(), values = new WeakMap();
function freezeManifest(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freezeManifest(child);
  }
  return value;
}
function storeManifest(directory, value) {
  const cached = values.get(value);
  if (cached?.directory === directory) return cached.reference;
  const reference = { $manifest: hash(value) }, file = path.join(directory, "manifests", `${reference.$manifest}.json`);
  if (!existsSync(file)) json(file, value);
  values.set(freezeManifest(value), { directory, reference });
  return reference;
}
function manifests(value, fields, directory, reading) {
  if (!value) return value;
  const result = {};
  for (const key of Object.keys(value)) {
    const field = Object.hasOwn(fields, key) ? fields[key] : fields["*"];
    if (field === undefined) { result[key] = value[key]; continue; }
    if (field !== true) { result[key] = manifests(value[key], field, directory, reading); continue; }
    if (!reading) {
      const getter = Object.getOwnPropertyDescriptor(value, key)?.get;
      result[key] = references.get(getter) ?? storeManifest(directory, value[key]);
      continue;
    }
    const reference = value[key];
    if (!reference || !/^[a-f0-9]{64}$/.test(reference.$manifest) || Object.keys(reference).length !== 1) throw new Error("Invalid snapshot manifest reference.");
    let loaded;
    const get = () => {
      if (!loaded) {
        loaded = readJSON(path.join(directory, "manifests", `${reference.$manifest}.json`));
        if (hash(loaded) !== reference.$manifest) throw new Error("Saved snapshot manifest changed.");
        // File names remain arbitrary dictionary keys after a process restart.
        if (["before", "files"].includes(key)) loaded = dictionary(loaded);
        else if (["original", "expected", "source"].includes(key)) loaded = { ...loaded, files: dictionary(loaded.files) };
        values.set(freezeManifest(loaded), { directory, reference });
      }
      return loaded;
    };
    references.set(get, reference);
    Object.defineProperty(result, key, { enumerable: true, configurable: true, get,
      set(next) { Object.defineProperty(this, key, { enumerable: true, configurable: true, writable: true, value: next }); } });
  }
  return result;
}
export function save(run, event, detail = {}) {
  run.events.push({ seq: run.events.length + 1, time: new Date().toISOString(), event, phase: run.phase, ...detail });
  json(path.join(run.directory, "run.json"), manifests(run, manifestFields, run.directory, false));
  // run.json is authoritative; replay repairs a crash between projection writes.
  atomic(path.join(run.directory, "events.jsonl"), run.events.map(entry => JSON.stringify(entry)).join("\n") + "\n");
  jsonIfChanged(path.join(run.directory, "validation.json"), run.validation);
}

// The controller owns the open file description. A short-lived helper acquires
// its lock through a duplicate descriptor; helper exit cannot release our copy.
export async function locked(directory, action) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const lockFile = path.join(directory, "controller.lock");
  const argv = process.platform === "darwin"
    ? ["python3", "-I", fileURLToPath(new URL("./macos-runtime.py", import.meta.url)), "lock", "3"]
    : ["flock", "-n", "-E", "75", "3"];
  const fd = openSync(lockFile, "a", 0o600);
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(argv[0], argv.slice(1), { stdio: ["ignore", "ignore", "ignore", fd], timeout: 5000, killSignal: "SIGKILL" });
      let failure;
      child.once("error", error => { failure = error; });
      child.once("close", (code, signal) => {
        if (!failure && code === 0 && !signal) resolve();
        else reject(new Error(code === 75 ? "Another controller holds this repository lock."
          : `Controller locking requires ${argv[0]} and a working kernel lock (${failure?.message ?? signal ?? `exit ${code}`}).`));
      });
    });
    return await action();
  } finally { closeSync(fd); }
}

function loadVersionedRun(directory, versions) {
  const run = readJSON(path.join(directory, "run.json"));
  if (path.resolve(directory) !== run.directory || !versions.includes(run.version)) throw new Error("Invalid run directory or version; older runs require their original controller. No state or counters were migrated or reset.");
  if (hash(readJSON(path.join(directory, "task-contract.json"))) !== run.contractHash) throw new Error("Frozen task contract changed.");
  return manifests(run, manifestFields, directory, true);
}
export const loadRun = directory => loadVersionedRun(directory, [RUN_VERSION]);
// Older versions share the readable journal and manifest schema. This reader is
// exclusively for releasing a settled reference, never resuming old work.
export const loadRunForRelease = directory => loadVersionedRun(directory, [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, RUN_VERSION]);
export function resultFile(run, id) { return path.join(run.directory, "assignments", id, "result.json"); }
export function hasResult(run, id) { return existsSync(resultFile(run, id)); }
