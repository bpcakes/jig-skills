import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs, { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { git, snapshot } from "../skills/review-fix-loop/scripts/repository.mjs";
import { cancelJob, claimJob } from "../skills/review-fix-loop/scripts/job-runtime.mjs";
import { hash, json, jsonIfChanged, loadRun, readJSON, recoverBlobPublications, RUN_VERSION, save, storeFile } from "../skills/review-fix-loop/scripts/run-store.mjs";
import { measureIO } from "./fixtures/store-io.mjs";

function fixture(t) {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "jig-store-test-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("256 unchanged 16 KiB files incur no blob writes, temporaries or syncs", t => {
  const directory = fixture(t), size = 16384;
  const files = Array.from({ length: 256 }, (_, i) => {
    const file = path.join(directory, String(i));
    writeFileSync(file, Buffer.alloc(size, i));
    return file;
  });
  const capture = () => files.map(file => storeFile(directory, file));
  const before = capture();
  const blobs = () => readdirSync(path.join(directory, "blobs")).sort();
  assert.deepEqual(blobs(), before.map(value => value.blob).sort());
  const repeat = measureIO(() => assert.deepEqual(capture(), before));
  assert.equal(repeat.readBytes, size * files.length);
  assert.equal(repeat.writtenBytes, 0);
  assert.equal(repeat.temporaryFiles, 0);
  assert.equal(repeat.syncs, 0);

  const changed = Buffer.alloc(size, "changed");
  writeFileSync(files[0], changed);
  const expected = before.slice();
  expected[0] = { ...before[0], blob: hash(changed) };
  const single = measureIO(() => assert.deepEqual(capture(), expected));
  assert.equal(single.readBytes, size * (files.length + 1));
  assert.equal(single.writtenBytes, size);
  assert.equal(single.temporaryFiles, 1);
  assert.equal(single.syncs, 2);
  assert.deepEqual(blobs(), [...before.map(value => value.blob), hash(changed)].sort());
});

test("snapshots reuse identical content across paths while recording each source mode", t => {
  const directory = fixture(t), root = path.join(directory, "repo");
  mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  const first = path.join(root, "first");
  writeFileSync(first, "shared");
  chmodSync(first, 0o644);
  const before = snapshot(root, directory);
  writeFileSync(path.join(root, "second"), "shared");
  chmodSync(path.join(root, "second"), 0o600);
  chmodSync(first, 0o755);
  let after;
  const counts = measureIO(() => { after = snapshot(root, { directory, expected: before }); });
  assert.equal(counts.writtenBytes, 0);
  assert.equal(counts.temporaryFiles, 0);
  assert.equal(counts.syncs, 0);
  assert.deepEqual(after.files.first, { ...before.files.first, mode: 0o755 });
  assert.deepEqual(after.files.second, { ...before.files.first, mode: 0o600 });
  assert.equal(after.sourceBytes, 12);
  assert.throws(() => snapshot(root, directory, { maxBytes: 11 }), { code: "STORAGE_LIMIT" });
});

test("backup links cost at most one scan per locked snapshot and never mask pending publications", t => {
  const directory = fixture(t), root = path.join(directory, "repo"), blobs = path.join(directory, "blobs");
  mkdirSync(root);
  git(root, "init", "-q", "--template=", "-b", "main");
  for (let i = 0; i < 16; i++) writeFileSync(path.join(root, String(i)), "file " + i);
  let expected = snapshot(root, directory);
  for (const [name, { blob }] of Object.entries(expected.files)) {
    fs.linkSync(path.join(blobs, blob), path.join(directory, "backup-" + name));
  }
  const retry = measureIO(() => snapshot(root, recoverBlobPublications(directory)));
  assert.equal(retry.blobScans, 1);
  assert.equal(retry.syncs, 1); // Mandatory sync before retrying pinned initialization.
  const capture = syncs => {
    const counts = measureIO(() => { expected = snapshot(root, { directory, expected }); });
    assert.ok(counts.blobScans <= 1);
    assert.equal(counts.syncs, syncs);
    assert.equal(counts.temporaryFiles, 0);
    assert.equal(counts.writtenBytes, 0);
  };
  capture(0);
  const content = "interrupted", digest = hash(content);
  const staging = path.join(blobs, `${digest}.${randomUUID()}.tmp`);
  writeFileSync(path.join(root, "z"), content);
  writeFileSync(staging, content, { mode: 0o600, flush: true });
  fs.linkSync(staging, path.join(blobs, digest));
  capture(1);
  assert.equal(fs.existsSync(staging), false);
  assert.equal(expected.files.z.blob, digest);
  capture(0);
  for (let i = 0; i < 16; i++) assert.equal(readFileSync(path.join(directory, "backup-" + i), "utf8"), "file " + i);
});

test("one directory sync covers earlier single-link publications only for the current controller operation", t => {
  const directory = fixture(t), root = path.join(directory, "repo");
  mkdirSync(root);
  git(root, "init", "-q", "--template=", "-b", "main");
  writeFileSync(path.join(root, "first"), "original");
  let expected = snapshot(root, directory);
  // An empty staging scan on a saved digest cannot stand in for a directory sync.
  fs.linkSync(path.join(directory, "blobs", expected.files.first.blob), path.join(directory, "backup"));
  for (const change of ["first change", "second change"]) {
    // An older controller may write between any two lock acquisitions.
    for (const name of ["second", "third"]) {
      const content = change + name;
      writeFileSync(path.join(root, name), content);
      writeFileSync(path.join(directory, "blobs", hash(content)), content, { mode: 0o600 });
    }
    const adoption = measureIO(() => { expected = snapshot(root, { directory, expected }); });
    assert.equal(adoption.syncs, 1);
    assert.equal(adoption.writtenBytes, 0);
    assert.equal(adoption.temporaryFiles, 0);
    const repeat = measureIO(() => snapshot(root, { directory, expected }));
    assert.equal(repeat.syncs, 0);
    assert.equal(repeat.writtenBytes, 0);
    assert.equal(repeat.temporaryFiles, 0);
  }
});

test("resumed saves preserve unchanged validation and repair stale or missing projections", t => {
  const directory = fixture(t), file = path.join(directory, "validation.json");
  json(path.join(directory, "task-contract.json"), {});
  save({ directory, contractHash: hash({}), version: RUN_VERSION, phase: "REVIEW",
    events: [], validation: [{ stdout: "pass" }] }, "created");
  const previous = lstatSync(file), run = loadRun(directory);
  const unchanged = measureIO(() => save(run, "review"));
  assert.equal(unchanged.temporaryFiles, 2); // run.json and events.jsonl
  assert.equal(unchanged.syncs, 4);
  assert.equal(lstatSync(file).ino, previous.ino);
  assert.equal(unchanged.readBytes, previous.size);

  run.validation[0].stdout = "fail";
  save(run, "validation-result");
  assert.deepEqual(readJSON(file), run.validation);
  json(file, [{ stdout: "pass" }]); // Same size, behind the authoritative run.
  save(loadRun(directory), "resumed");
  assert.deepEqual(readJSON(file), run.validation);
  rmSync(file);
  save(loadRun(directory), "resumed");
  assert.deepEqual(readJSON(file), run.validation);

  const target = path.join(directory, "other");
  json(target, run.validation);
  rmSync(file);
  symlinkSync(target, file);
  save(loadRun(directory), "resumed");
  assert.ok(lstatSync(file).isFile());
  assert.deepEqual(readJSON(target), run.validation);
  const projected = readFileSync(path.join(directory, "events.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(projected, loadRun(directory).events);
});

test("a failed projection comparison cannot mask a replacement failure", t => {
  const file = path.join(fixture(t), "validation.json"), open = fs.openSync;
  json(file, []);
  fs.openSync = (name, ...args) => {
    if (name === file) throw Object.assign(new Error("Cannot read"), { code: "EACCES" });
    if (name.startsWith(file + ".")) throw Object.assign(new Error("Cannot replace"), { code: "ENOSPC" });
    return open(name, ...args);
  };
  syncBuiltinESMExports();
  try { assert.throws(() => jsonIfChanged(file, []), { code: "ENOSPC" }); }
  finally { fs.openSync = open; syncBuiltinESMExports(); }
  assert.deepEqual(readJSON(file), []);
});

test("repeated cancellation leaves a live worker's claim intact without rewriting the marker", t => {
  const directory = fixture(t), worker = { pid: process.pid };
  assert.equal(claimJob(directory, worker), true);
  cancelJob(directory, "stop");
  const repeat = measureIO(() => cancelJob(directory, "stop"));
  assert.equal(repeat.writtenBytes, 0);
  assert.equal(repeat.temporaryFiles, 0);
  assert.equal(repeat.syncs, 0);
  assert.deepEqual(readJSON(path.join(directory, "claimed")), worker);
  assert.deepEqual(readJSON(path.join(directory, "cancel")), { reason: "stop" });
  assert.deepEqual(readdirSync(directory).sort(), ["cancel", "claimed"]);
});
