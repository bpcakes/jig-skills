import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { CANCELLATION_SIGNALS } from "../skills/panel-review/scripts/signal-cancellation.mjs";

const moduleUrl = new URL("../skills/panel-review/scripts/signal-cancellation.mjs", import.meta.url).href;
const bridge = fileURLToPath(new URL("../skills/review-fix-loop/scripts/provider-bridge.mjs", import.meta.url));

// A process that installs the handlers, reports each abort, and then waits on
// work that never observes it.
function probe(t, settleMs) {
  const script = [
    `import { installSignalCancellation } from ${JSON.stringify(moduleUrl)};`,
    `const cancellation = installSignalCancellation({ subject: "probe", settleMs: ${settleMs} });`,
    'cancellation.signal.addEventListener("abort", () => console.log(JSON.stringify({',
    "  message: cancellation.signal.reason.message,",
    "  cancelled: cancellation.signal.reason.cancelled,",
    "  parentSignal: cancellation.parentSignal,",
    "})));",
    'console.log("ready");',
    "setInterval(() => {}, 1000);",
  ].join("\n");
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => {
    if (child.exitCode == null && child.signalCode == null) child.kill("SIGKILL");
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  return { child, line: async () => (await lines.next()).value };
}

test("interrupt, terminate and hang-up are the signals that cancel", () => {
  assert.deepEqual([...CANCELLATION_SIGNALS], ["SIGINT", "SIGTERM", "SIGHUP"]);
});

for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  test(`${name} becomes a cancellation that names it instead of ending the process`, async (t) => {
    const { child, line } = probe(t, 60_000);
    assert.equal(await line(), "ready");
    child.kill(name);
    assert.deepEqual(JSON.parse(await line()), { message: `probe received ${name}`, cancelled: true, parentSignal: name });
    assert.equal(child.exitCode ?? child.signalCode, null, "the caller ends the process once its work has stopped");
  });
}

test("a repeated signal is ignored while work is stopping, and ends a process that is stuck", async (t) => {
  const settleMs = 2_000;
  const { child, line } = probe(t, settleMs);
  assert.equal(await line(), "ready");
  child.kill("SIGTERM");
  assert.equal(JSON.parse(await line()).parentSignal, "SIGTERM");
  const abortedAt = Date.now();

  child.kill("SIGINT");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(child.exitCode ?? child.signalCode, null, "a second Ctrl-C does not cut the work short");

  // This process never stops its work. Once that is evident, a signal ends it.
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, abortedAt + settleMs + 100 - Date.now())));
  const exit = once(child, "exit");
  child.kill("SIGINT");
  const unresponsive = setTimeout(() => child.kill("SIGKILL"), 5_000);
  const ended = await exit;
  clearTimeout(unresponsive);
  assert.deepEqual(ended, [null, "SIGINT"]);
});

test("the loop's provider bridge stops waiting for its assignment at the first signal", async (t) => {
  const temporary = mkdtempSync(path.join(os.tmpdir(), "jig-bridge-signal-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const child = spawn(process.execPath, [bridge, "claude"], { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, TMPDIR: temporary } });
  t.after(() => {
    if (child.exitCode == null && child.signalCode == null) child.kill("SIGKILL");
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  // More than a pipe holds: once it is all written the bridge is reading, so
  // its handlers are installed. The assignment itself never arrives.
  child.stdin.on("error", () => {});
  await new Promise((resolve, reject) => child.stdin.write(" ".repeat(1024 * 1024), (error) => (error ? reject(error) : resolve())));

  const exit = once(child, "exit");
  child.kill("SIGINT");
  const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
  const [code, signal] = await exit;
  clearTimeout(timer);

  assert.deepEqual([code, signal], [0, null], "the bridge reports the interruption as a result");
  assert.deepEqual(JSON.parse(output), { error: "adapter received SIGINT", execution: "uncertain" });
});

test("the loop's provider bridge reads an assignment that arrives split inside a character", async (t) => {
  const temporary = mkdtempSync(path.join(os.tmpdir(), "jig-bridge-input-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  // The provider name is the one part of an assignment the bridge compares with
  // something outside it, so it shows whether the text arrived intact.
  const provider = "✔";
  const child = spawn(process.execPath, [bridge, provider], { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, TMPDIR: temporary } });
  t.after(() => {
    if (child.exitCode == null && child.signalCode == null) child.kill("SIGKILL");
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stdin.on("error", () => {});
  const bytes = Buffer.from(`${" ".repeat(1024 * 1024)}${JSON.stringify({ provider })}`);
  const split = bytes.indexOf(Buffer.from(provider)) + 1;
  const write = (part) => new Promise((resolve, reject) => child.stdin.write(part, (error) => (error ? reject(error) : resolve())));
  // More than a pipe holds, so the bridge is reading by the time this is
  // written; the pause lets it take what is left, which ends mid-character.
  await write(bytes.subarray(0, split));
  await new Promise((resolve) => setTimeout(resolve, 250));
  await write(bytes.subarray(split));
  child.stdin.end();
  const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
  const [code, signal] = await once(child, "exit");
  clearTimeout(timer);

  assert.deepEqual([code, signal], [0, null]);
  // A provider that matched; with a damaged name the bridge reports a mismatch.
  assert.deepEqual(JSON.parse(output), { error: "Bridge requires a Claude, Codex, Cursor, or Antigravity review or adjudication assignment." });
});

test("runCliMain catches synchronous startup errors, disposes on non-Error throws, and parseScopedArgs caps timeout-ms", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "jig-cli-main-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const beforeFail = path.join(dir, "before-fail.mjs");
  writeFileSync(beforeFail, [
    `import { runCliMain } from ${JSON.stringify(moduleUrl)};`,
    'runCliMain(import.meta.url, { subject: "t", before: () => { throw new Error("startup boom"); }, formatError: (e) => `demo failed: ${e.message}`, run: async () => "ok" });',
  ].join("\n"));
  const beforeResult = spawnSync(process.execPath, [beforeFail], { encoding: "utf8", timeout: 15_000 });
  assert.equal(beforeResult.status, 1);
  assert.equal(beforeResult.stderr, "demo failed: startup boom\n");

  const nullThrow = path.join(dir, "null-throw.mjs");
  writeFileSync(nullThrow, [
    `import { CANCELLATION_SIGNALS, runCliMain } from ${JSON.stringify(moduleUrl)};`,
    "const totalListeners = () => CANCELLATION_SIGNALS.reduce((sum, name) => sum + process.listenerCount(name), 0);",
    "const before = totalListeners();",
    "let during = -1;",
    'process.on("beforeExit", () => { process.stdout.write(JSON.stringify({ before, during, after: totalListeners() })); });',
    'runCliMain(import.meta.url, { subject: "t", formatError: (e) => `demo failed: ${e.message}`, run: async () => { during = totalListeners(); throw null; } });',
  ].join("\n"));
  const nullResult = spawnSync(process.execPath, [nullThrow], { encoding: "utf8", timeout: 15_000 });
  assert.equal(nullResult.status, 1);
  assert.equal(nullResult.stderr, "demo failed: null\n");
  const counts = JSON.parse(nullResult.stdout);
  assert.equal(counts.during, counts.before + CANCELLATION_SIGNALS.length);
  assert.equal(counts.after, counts.before);

  const { parseScopedArgs } = await import("../skills/panel-review/scripts/git-runtime.mjs");
  assert.throws(
    () => parseScopedArgs(["--scope", "working-tree", "--timeout-ms", "3000000000"], { requireFingerprint: false, allowTaskBrief: false }),
    /--timeout-ms must be a positive integer/,
  );
});

test("every panel-review script can be imported from stdin without an argv[1] file", () => {
  const scriptsDir = fileURLToPath(new URL("../skills/panel-review/scripts/", import.meta.url));
  const files = readdirSync(scriptsDir).filter((name) => name.endsWith(".mjs")).sort();
  const imports = files.map((name) => `await import(${JSON.stringify(new URL(`../skills/panel-review/scripts/${name}`, import.meta.url).href)});`).join("\n");
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-"],
    {
      input: `${imports}\nconsole.log(${files.length});\n`,
      encoding: "utf8",
      timeout: 15000,
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), String(files.length));
});

test("withSignalCancellation aborts async work on SIGTERM and restores default signal termination before sync work", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "jig-with-sig-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Case 1: SIGTERM during the async phase aborts the signal, skips post-phase work, and re-raises SIGTERM.
  const asyncPhase = path.join(dir, "async-phase.mjs");
  writeFileSync(asyncPhase, [
    `import { withSignalCancellation } from ${JSON.stringify(moduleUrl)};`,
    'await withSignalCancellation("demo", async (signal) => {',
    "  const active = setInterval(() => {}, 1000);",
    '  console.log("async-ready");',
    '  await new Promise((resolve) => signal.addEventListener("abort", () => { clearInterval(active); console.log("aborted"); resolve(); }, { once: true }));',
    '});',
    'console.log("post-sync-ran");',
  ].join("\n"));
  const child1 = spawn(process.execPath, [asyncPhase], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { if (child1.exitCode === null && child1.signalCode === null) child1.kill("SIGKILL"); });
  const lines1 = [];
  const rl1 = createInterface({ input: child1.stdout });
  rl1.on("line", (line) => lines1.push(line));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for async-ready")), 10_000);
    rl1.on("line", (line) => { if (line === "async-ready") { clearTimeout(timer); resolve(); } });
    child1.once("exit", () => { clearTimeout(timer); reject(new Error("exited before async-ready")); });
  });
  child1.kill("SIGTERM");
  const [code1, sig1] = await once(child1, "exit");
  assert.deepEqual([code1, sig1], [null, "SIGTERM"]);
  assert.ok(lines1.includes("aborted"));
  assert.equal(lines1.includes("post-sync-ran"), false);

  // Case 2: Once withSignalCancellation settles, default OS SIGTERM terminates a blocking sync phase immediately.
  const syncPhase = path.join(dir, "sync-phase.mjs");
  writeFileSync(syncPhase, [
    `import { CANCELLATION_SIGNALS, withSignalCancellation } from ${JSON.stringify(moduleUrl)};`,
    "const total = () => CANCELLATION_SIGNALS.reduce((sum, name) => sum + process.listenerCount(name), 0);",
    "const before = total();",
    "let during = -1;",
    'await withSignalCancellation("demo", async () => { during = total(); });',
    "const after = total();",
    'console.log(JSON.stringify({ before, during, after }));',
    'console.log("sync-ready");',
    "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_000);",
    'console.log("post-sync-completed");',
  ].join("\n"));
  const child2 = spawn(process.execPath, [syncPhase], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { if (child2.exitCode === null && child2.signalCode === null) child2.kill("SIGKILL"); });
  const lines2 = [];
  const rl2 = createInterface({ input: child2.stdout });
  rl2.on("line", (line) => lines2.push(line));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for sync-ready")), 10_000);
    rl2.on("line", (line) => { if (line === "sync-ready") { clearTimeout(timer); resolve(); } });
    child2.once("exit", () => { clearTimeout(timer); reject(new Error("exited before sync-ready")); });
  });
  const startedAt = Date.now();
  child2.kill("SIGTERM");
  const [code2, sig2] = await once(child2, "exit");
  assert.deepEqual([code2, sig2], [null, "SIGTERM"]);
  assert.ok(Date.now() - startedAt < 5_000, "OS default SIGTERM must interrupt synchronous phase promptly");
  const counts2 = JSON.parse(lines2[0]);
  assert.equal(counts2.during, counts2.before + CANCELLATION_SIGNALS.length);
  assert.equal(counts2.after, counts2.before);
  assert.equal(lines2.includes("post-sync-completed"), false);
});
