import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Signal handling shared by the command-line entry points. Each of them runs
// child process groups that outlive this process unless it stops them, so a
// signal becomes an abort the running work observes, and the entry point
// re-raises the signal once that work has stopped.

// Closing a terminal sends SIGHUP, which would otherwise end the process with
// its child groups still running.
const CANCELLATION_SIGNALS = Object.freeze(["SIGINT", "SIGTERM", "SIGHUP"]);
// Stopping a process group takes about a second: a 500 ms grace, SIGKILL, and a
// 500 ms stdio drain. Well past that, the process is stuck rather than busy.
const SIGNAL_SETTLE_MS = 5 * 1000;

// The handlers stay installed until dispose(): a repeated signal, such as a
// second Ctrl-C, must not end the process while it is still stopping its child
// groups and removing evidence. If that has not finished settleMs after the
// first signal, something is waiting on work that ignores the cancellation, and
// the next signal ends the process as it would without these handlers.
function installSignalCancellation({ subject = "process", settleMs = SIGNAL_SETTLE_MS } = {}) {
  const controller = new AbortController();
  let parentSignal = null;
  let signalledAt = 0;
  const handlers = new Map();
  const dispose = () => {
    for (const [signal, handler] of handlers) {
      process.removeListener(signal, handler);
    }
  };
  for (const signal of CANCELLATION_SIGNALS) {
    const handler = () => {
      if (parentSignal) {
        if (Date.now() - signalledAt < settleMs) return;
        dispose();
        process.kill(process.pid, signal);
        return;
      }
      parentSignal = signal;
      signalledAt = Date.now();
      controller.abort(Object.assign(
        new Error(`${subject} received ${signal}`),
        { cancelled: true, parentSignal: signal },
      ));
    };
    handlers.set(signal, handler);
    process.on(signal, handler);
  }
  return {
    signal: controller.signal,
    get parentSignal() {
      return parentSignal;
    },
    dispose,
  };
}

function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  const target = fileURLToPath(metaUrl);
  if (path.resolve(process.argv[1]) === target) return true;
  try {
    return realpathSync(process.argv[1]) === realpathSync(target);
  } catch {
    return false;
  }
}

// Scope JS signal trapping strictly to an async, AbortSignal-cooperative step
// inside hybrid sync/async CLIs. Once fn settles, default OS signal disposition
// is restored immediately so subsequent synchronous work cannot swallow signals.
async function withSignalCancellation(subject, fn) {
  const cancellation = installSignalCancellation({ subject });
  let parentSignal = null;
  try {
    const value = await fn(cancellation.signal);
    parentSignal = cancellation.parentSignal;
    if (!parentSignal) return value;
  } catch (error) {
    parentSignal = cancellation.parentSignal
      ?? (error && typeof error === "object" ? error.parentSignal : null)
      ?? null;
    if (!parentSignal) throw error;
  } finally {
    cancellation.dispose();
  }
  return new Promise(() => {
    setTimeout(() => {}, 60_000);
    process.kill(process.pid, parentSignal);
  });
}

function runCliMain(metaUrl, { subject, formatError, before, run }) {
  if (!isMainModule(metaUrl)) return;
  (async () => {
    let cancellation = null;
    let parentSignal = null;
    try {
      before?.();
      cancellation = installSignalCancellation({ subject });
      const output = await run(cancellation.signal);
      if (output !== undefined) process.stdout.write(`${output}\n`);
      parentSignal = cancellation.parentSignal;
    } catch (thrown) {
      const error = thrown instanceof Error ? thrown : new Error(String(thrown));
      parentSignal = cancellation?.parentSignal
        ?? (thrown && typeof thrown === "object" ? thrown.parentSignal : null)
        ?? null;
      if (!parentSignal) {
        process.stderr.write(`${formatError(error)}\n`);
        process.exitCode = error.timedOut ? 124 : 1;
      }
    } finally {
      cancellation?.dispose();
    }
    if (parentSignal) process.kill(process.pid, parentSignal);
  })();
}

export { CANCELLATION_SIGNALS, installSignalCancellation, isMainModule, runCliMain, withSignalCancellation };
