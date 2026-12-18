import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { measureIO } from "../tests/fixtures/store-io.mjs";

// Supply a second checkout to measure an older run-store with this same driver.
const scripts = path.resolve(process.argv[2] ?? ".", "plugins/jig-review/skills/review-fix-loop/scripts");
const { storeFile, save } = await import(pathToFileURL(path.join(scripts, "run-store.mjs")));
const { cancelJob, claimJob } = await import(pathToFileURL(path.join(scripts, "job-runtime.mjs")));
const { git, snapshot } = await import(pathToFileURL(path.join(scripts, "repository.mjs")));
const directory = mkdtempSync(path.join(tmpdir(), "jig-store-io-"));
try {
  const root = path.join(directory, "source");
  mkdirSync(root);
  const files = Array.from({ length: 256 }, (_, i) => {
    const file = path.join(root, String(i));
    writeFileSync(file, Buffer.alloc(16384, i));
    return file;
  });
  let blobs = 0;
  function capture() {
    const counts = measureIO(() => { for (const file of files) storeFile(directory, file); });
    const total = readdirSync(path.join(directory, "blobs")).length;
    const installed = total - blobs;
    blobs = total;
    return { ...counts, installed };
  }
  const cold = capture(), unchanged = capture();
  writeFileSync(files[0], Buffer.alloc(16384, "changed"));
  const changed = capture();
  git(root, "init", "-q", "--template=", "-b", "main");
  git(root, "add", ".");
  snapshot(root, directory); // Warm the Git comparison blobs too.
  const tracked = measureIO(() => snapshot(root, directory));

  const validation = Array.from({ length: 4 }, (_, i) => ({ checkId: String(i), stdout: "x".repeat(16384) }));
  const run = { directory, phase: "REVIEW", events: [], validation };
  save(run, "created");
  const checkpoints = measureIO(() => {
    for (let i = 0; i < 32; i++) save(run, "assignment", { id: i });
  });
  claimJob(directory, { pid: process.pid });
  cancelJob(directory, "stop");
  const cancellations = measureIO(() => {
    for (let i = 0; i < 32; i++) cancelJob(directory, "stop");
  });
  console.log(JSON.stringify({ cold, unchanged, changed, tracked, checkpoints, cancellations }));
} finally { rmSync(directory, { recursive: true, force: true }); }
