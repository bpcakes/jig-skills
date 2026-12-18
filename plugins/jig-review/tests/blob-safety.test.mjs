import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { hash, readBlob, storeBlob, storeFile } from "../skills/review-fix-loop/scripts/run-store.mjs";
import { storedBytes } from "../skills/review-fix-loop/scripts/storage-budget.mjs";
import { measureIO } from "./fixtures/store-io.mjs";

const storeModule = new URL("../skills/review-fix-loop/scripts/run-store.mjs", import.meta.url).href;

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(tmpdir(), "jig-blob-safety-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "source"), blobs = path.join(directory, "blobs");
  const bytes = Buffer.from("source content\n"), digest = hash(bytes);
  fs.writeFileSync(file, bytes);
  return { directory, file, blobs, bytes, digest, destination: path.join(blobs, digest) };
}

// Force interleavings at specific syscalls without timing assumptions.
function intercept(method, trap, action) {
  const original = fs[method];
  fs[method] = (...args) => trap(original, ...args);
  syncBuiltinESMExports();
  try { return action(); }
  finally { fs[method] = original; syncBuiltinESMExports(); }
}

test("source limits, admission identity and symlink checks still apply on hits", t => {
  const { directory, file, bytes, digest, blobs } = fixture(t);
  const limited = () => storeFile(directory, file, { maxBytes: bytes.length - 1 });
  assert.throws(limited, { code: "STORAGE_LIMIT" });
  assert.equal(fs.existsSync(blobs), false);
  assert.equal(storeBlob(directory, bytes), digest);
  assert.throws(limited, { code: "STORAGE_LIMIT" });
  const expectedStat = fs.lstatSync(file);
  fs.renameSync(file, file + ".old");
  fs.writeFileSync(file, bytes);
  assert.throws(() => storeFile(directory, file, { expectedStat }), /File changed/);
  fs.unlinkSync(file);
  fs.symlinkSync(file + ".old", file);
  assert.throws(() => storeFile(directory, file), { code: "UNSUPPORTED_REPOSITORY" });
  assert.deepEqual(fs.readdirSync(blobs), [digest]);
});

test("reject symlinked storage and truncated blobs, and verify equal-size content on use", t => {
  const { directory, file, blobs, destination, bytes, digest } = fixture(t);
  fs.symlinkSync(directory, blobs);
  assert.throws(() => storeFile(directory, file), /Invalid blob directory/);
  fs.unlinkSync(blobs);
  fs.mkdirSync(blobs);
  fs.symlinkSync(file, destination);
  assert.throws(() => storeFile(directory, file), /Saved content changed/);
  fs.unlinkSync(destination);
  fs.writeFileSync(destination, "partial");
  assert.throws(() => storeFile(directory, file), /Saved content changed/);
  fs.writeFileSync(destination, Buffer.alloc(bytes.length));
  assert.throws(() => readBlob(directory, digest), /Saved content changed/);
  assert.deepEqual(fs.readFileSync(file), bytes);
});

for (const change of ["replacement", "chmod"]) test(`reject ${change} between hash and copy even with identical bytes`, t => {
  const { directory, file, blobs, bytes } = fixture(t);
  fs.chmodSync(file, 0o600);
  intercept("openSync", (open, name, ...args) => {
    if (name.endsWith(".tmp")) {
      if (change === "chmod") fs.chmodSync(file, 0o700);
      else { fs.renameSync(file, file + ".old"); fs.writeFileSync(file, bytes, { mode: 0o600 }); }
    }
    return open(name, ...args);
  }, () => assert.throws(() => storeFile(directory, file), /File changed/));
  assert.deepEqual(fs.readdirSync(blobs), []);
});

for (const change of ["source mutation", "inconsistent digest"]) test(`reject ${change} during the copy pass`, t => {
  const { directory, file, blobs } = fixture(t);
  let reads = 0;
  intercept("readSync", (read, fd, buffer, ...args) => {
    const count = read(fd, buffer, ...args);
    if (++reads === 2) {
      if (change === "source mutation") fs.appendFileSync(file, "changed");
      else buffer[0] ^= 1; // Different bytes despite identical file metadata.
    }
    return count;
  }, () => assert.throws(() => storeFile(directory, file), /File changed/));
  assert.equal(reads, 2);
  assert.deepEqual(fs.readdirSync(blobs), []);
});

for (const failure of ["writeSync", "fsyncSync", "linkSync"]) test(`clean up and retry a failed ${failure}`, t => {
  const { directory, file, blobs, digest, bytes } = fixture(t);
  intercept(failure, (original, ...args) => {
    if (failure === "writeSync") original(args[0], args[1], 0, 1);
    throw new Error("interrupted");
  }, () => assert.throws(() => storeFile(directory, file), /interrupted/));
  assert.deepEqual(fs.readdirSync(blobs), []);
  assert.equal(storeFile(directory, file).blob, digest);
  assert.deepEqual(readBlob(directory, digest), bytes);
});

test("sync file before publication and keep the staging link until the directory sync succeeds", t => {
  const { directory, file, blobs, digest, destination, bytes } = fixture(t);
  const synced = [];
  intercept("fsyncSync", (sync, fd) => {
    const stat = fs.fstatSync(fd);
    if (stat.isFile()) {
      assert.equal(fs.existsSync(destination), false);
      assert.equal(stat.size, bytes.length);
      synced.push("file");
      return sync(fd);
    }
    assert.equal(stat.ino, fs.lstatSync(blobs).ino);
    assert.equal(fs.statSync(destination).nlink, 2);
    synced.push("directory");
    throw new Error("directory sync failed");
  }, () => assert.throws(() => storeFile(directory, file), /directory sync failed/));
  assert.deepEqual(synced, ["file", "directory"]);
  assert.deepEqual(readBlob(directory, digest), bytes);
  assert.equal(fs.statSync(destination).nlink, 2);
  assert.equal(storedBytes(blobs), bytes.length);
  const retry = measureIO(() => assert.equal(storeBlob(directory, bytes), digest));
  assert.equal(retry.syncs, 1);
  assert.equal(retry.writtenBytes, 0);
  assert.deepEqual(fs.readdirSync(blobs), [digest]);
});

test("a process exiting mid-write leaves no partial digest and does not prevent retry", t => {
  const { directory, file, digest, destination, bytes } = fixture(t);
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { storeFile } from ${JSON.stringify(storeModule)};
    const write = fs.writeSync;
    fs.writeSync = (fd, buffer) => { write(fd, buffer, 0, 1); process.exit(75); };
    syncBuiltinESMExports();
    storeFile(process.argv[1], process.argv[2]);
  `, directory, file]);
  assert.equal(child.status, 75, child.stderr.toString());
  assert.equal(fs.existsSync(destination), false);
  assert.equal(storeFile(directory, file).blob, digest);
  assert.deepEqual(readBlob(directory, digest), bytes);
});

test("a new process recovers a linked blob after exit before the directory sync", t => {
  const { directory, file, blobs, bytes, digest, destination } = fixture(t);
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { storeBlob } from ${JSON.stringify(storeModule)};
    const sync = fs.fsyncSync;
    fs.fsyncSync = fd => fs.fstatSync(fd).isDirectory() ? process.exit(75) : sync(fd);
    syncBuiltinESMExports();
    storeBlob(process.argv[1], fs.readFileSync(process.argv[2]));
  `, directory, file]);
  assert.equal(child.status, 75, child.stderr.toString());
  const published = fs.statSync(destination);
  const retry = measureIO(() => assert.equal(storeFile(directory, file).blob, digest));
  assert.equal(retry.syncs, 1);
  assert.equal(retry.writtenBytes, 0);
  assert.equal(retry.temporaryFiles, 0);
  assert.equal(fs.statSync(destination).ino, published.ino);
  assert.deepEqual(fs.readdirSync(blobs), [digest]);
  assert.deepEqual(readBlob(directory, digest), bytes);
  assert.equal(measureIO(() => storeBlob(directory, bytes)).syncs, 0);
});

test("unlocked hits distinguish backup links from a later interrupted publication", t => {
  const { directory, file, blobs, bytes, digest, destination } = fixture(t);
  storeFile(directory, file);
  const backup = path.join(directory, "backup");
  fs.linkSync(destination, backup);
  assert.equal(measureIO(() => storeFile(directory, file)).syncs, 0);

  const next = Buffer.from("another publisher"), target = path.join(blobs, hash(next));
  const staging = target + "." + randomUUID() + ".tmp";
  fs.writeFileSync(staging, next, { mode: 0o600, flush: true });
  fs.linkSync(staging, target);
  const recovered = measureIO(() => storeBlob(directory, next));
  assert.equal(recovered.syncs, 1);
  assert.equal(recovered.writtenBytes, 0);
  assert.deepEqual(fs.readdirSync(blobs).sort(), [digest, hash(next)].sort());
  assert.deepEqual(fs.readFileSync(backup), bytes);
});

test("a competing publication after a backup scan still requires recovery", t => {
  const { directory, file, blobs, bytes, digest, destination } = fixture(t);
  const run = { directory, expected: { files: {}, repositories: {} } };
  const previous = storeBlob(run, "saved");
  fs.linkSync(path.join(blobs, previous), path.join(directory, "backup"));
  const other = path.join(blobs, `${digest}.${randomUUID()}.tmp`);
  fs.writeFileSync(other, bytes, { mode: 0o600, flush: true });
  assert.equal(measureIO(() => storeBlob(run, "saved")).syncs, 0);

  const counts = intercept("linkSync", (link, temporary, target) => {
    link(other, target); // The other writer wins, then stops before syncing.
    return link(temporary, target);
  }, () => measureIO(() => storeFile(run, file)));
  assert.equal(counts.syncs, 2); // Our temporary file and the winner's directory entry.
  assert.equal(fs.statSync(destination).nlink, 1);
  assert.deepEqual(fs.readdirSync(blobs).sort(), [previous, digest].sort());
});

test("a concurrent hit can finish publication without removing another writer's temporary", t => {
  const { directory, file, blobs, digest, destination, bytes } = fixture(t);
  fs.mkdirSync(blobs);
  const other = path.join(blobs, `${digest}.${randomUUID()}.tmp`);
  fs.writeFileSync(other, bytes);
  fs.linkSync(other, path.join(directory, "unrelated-link")); // Same size and link count, different inode.
  let assisted = false;
  const saved = intercept("fsyncSync", (sync, fd) => {
    if (fs.fstatSync(fd).isDirectory()) {
      assert.equal(fs.statSync(destination).nlink, 2);
      assert.equal(storedBytes(blobs), 2 * bytes.length); // The other temporary still counts.
      execFileSync(process.execPath, ["--input-type=module", "-e",
        `import { storeFile } from ${JSON.stringify(storeModule)}; storeFile(process.argv[1], process.argv[2]);`, directory, file]);
      assert.equal(fs.statSync(destination).nlink, 1);
      assisted = true;
    }
    return sync(fd);
  }, () => storeFile(directory, file));
  assert.ok(assisted);
  assert.equal(saved.blob, digest);
  assert.deepEqual(fs.readFileSync(other), bytes);
  assert.deepEqual(fs.readdirSync(blobs).sort(), [digest, path.basename(other)].sort());
  assert.equal(measureIO(() => storeFile(directory, file)).syncs, 0);
});

test("a concurrent publisher wins without being overwritten or exposing partial content", t => {
  const { directory, file, blobs, digest, destination, bytes } = fixture(t);
  let winner;
  const saved = intercept("linkSync", (link, temporary, target) => {
    assert.equal(fs.existsSync(target), false);
    assert.deepEqual(fs.readFileSync(temporary), bytes);
    execFileSync(process.execPath, ["--input-type=module", "-e",
      `import { storeFile } from ${JSON.stringify(storeModule)}; storeFile(process.argv[1], process.argv[2]);`, directory, file]);
    winner = fs.lstatSync(destination).ino;
    return link(temporary, target);
  }, () => storeFile(directory, file));
  assert.equal(saved.blob, digest);
  assert.deepEqual(fs.readdirSync(blobs), [digest]);
  assert.equal(fs.lstatSync(destination).ino, winner);
  assert.deepEqual(readBlob(directory, digest), bytes);
});
