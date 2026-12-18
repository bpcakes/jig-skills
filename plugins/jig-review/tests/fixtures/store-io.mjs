import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

// Instrument only the synchronous store operation. Count actual short reads
// and writes, and count a whole-file API once even if Node calls back into fs.
export function measureIO(action) {
  const counts = { readBytes: 0, writtenBytes: 0, temporaryFiles: 0, syncs: 0, blobScans: 0, copies: 0, copiedBytes: 0 };
  const original = {};
  let nested = false;
  const observe = (method, count) => {
    original[method] = fs[method];
    fs[method] = (...args) => {
      if (nested) return original[method](...args);
      nested = true;
      try {
        const result = original[method](...args);
        count(result, ...args);
        return result;
      } finally { nested = false; }
    };
  };
  observe("readSync", bytes => { counts.readBytes += bytes; });
  observe("writeSync", bytes => { counts.writtenBytes += bytes; });
  observe("readFileSync", bytes => { counts.readBytes += Buffer.byteLength(bytes); });
  observe("writeFileSync", (_, file, bytes) => { counts.writtenBytes += Buffer.byteLength(bytes); });
  observe("copyFileSync", (_, source) => { counts.copies++; counts.copiedBytes += fs.statSync(source).size; });
  for (const method of ["opendirSync", "readdirSync"]) {
    observe(method, (_, directory) => { if (path.basename(directory) === "blobs") counts.blobScans++; });
  }
  observe("openSync", (_, file, flags) => {
    if (typeof flags === "string" ? flags.includes("x") : flags & fs.constants.O_EXCL) counts.temporaryFiles++;
  });
  observe("fsyncSync", () => { counts.syncs++; });
  observe("fdatasyncSync", () => { counts.syncs++; });
  syncBuiltinESMExports();
  try {
    const start = performance.now();
    action();
    return { ...counts, ms: Number((performance.now() - start).toFixed(2)) };
  } finally { Object.assign(fs, original); syncBuiltinESMExports(); }
}
