// A durable copy of what one provider session printed, kept so a reviewer's
// actions can be audited after the run. The review-fix controller names the file
// through TRANSCRIPT_VARIABLE; a standalone panel review keeps none.
import { closeSync, openSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";

const TRANSCRIPT_VARIABLE = "JIG_REVIEW_TRANSCRIPT";
// The name the review-fix controller gives the record in an assignment's
// directory; its facts file sits beside it.
const TRANSCRIPT_FILE = "transcript.jsonl";
const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
// "event-stream" is the provider's own record of each tool call and result;
// "final-output" is only what the provider printed at the end.
const TRANSCRIPT_KINDS = new Set(["event-stream", "final-output"]);

// A transcript failure is this adapter's, never the provider's: it must not be
// read as a provider error and disable an otherwise working reviewer.
function transcriptError(action, error) {
  return Object.assign(new Error(`Review transcript ${action} failed: ${error.message}`), { providerError: "" });
}

function transcriptMetaPath(file) {
  const parsed = path.parse(file);
  return path.join(parsed.dir, `${parsed.name}.meta.json`);
}

function normalizeTranscriptPath(value) {
  if (value == null || value === "") return null;
  if (typeof value !== "string" || !path.isAbsolute(value) || /[\0\r\n]/.test(value)) {
    throw transcriptError("setup", new Error(`${TRANSCRIPT_VARIABLE} must be one absolute path`));
  }
  return path.normalize(value);
}

// Opening happens before the provider starts, so a missing or unwritable
// location stops the review before anything unrecorded can run. Bytes past the
// limit are counted but not kept, and the provider keeps running.
function openTranscript(file, { provider, kind, limitBytes = MAX_TRANSCRIPT_BYTES } = {}) {
  file = normalizeTranscriptPath(file);
  if (!file) return null;
  if (!TRANSCRIPT_KINDS.has(kind)) throw new Error(`Unsupported transcript kind: ${kind}`);
  let descriptor;
  try {
    descriptor = openSync(file, "w", 0o600);
  } catch (error) {
    throw transcriptError("setup", error);
  }
  let bytes = 0;
  let retainedBytes = 0;
  let closed = false;
  let failed = false;
  return {
    file,
    write(chunk) {
      if (closed || !chunk?.length) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      const kept = buffer.subarray(0, Math.max(0, limitBytes - retainedBytes));
      try {
        let offset = 0;
        while (offset < kept.length) {
          const written = writeSync(descriptor, kept, offset);
          if (written === 0) throw new Error("write made no progress");
          offset += written;
          retainedBytes += written;
        }
      } catch (error) {
        failed = true;
        throw transcriptError("write", error);
      }
    },
    // The facts file is written last: its absence marks a session that was
    // killed before its adapter could settle, or whose record could not be
    // completed, so the transcript beside it may be partial. A record cut short
    // by a write error therefore gets none; it is not a session that merely
    // reached the size limit. Closing runs while a review settles or fails and
    // never replaces that outcome with its own.
    close() {
      if (closed) return null;
      closed = true;
      const facts = { provider, kind, bytes, retainedBytes, truncated: bytes > retainedBytes };
      try {
        closeSync(descriptor);
        if (failed) return null;
        writeFileSync(transcriptMetaPath(file), `${JSON.stringify(facts, null, 2)}\n`, { mode: 0o600 });
      } catch {
        return null;
      }
      return facts;
    },
  };
}

export {
  MAX_TRANSCRIPT_BYTES,
  TRANSCRIPT_FILE,
  TRANSCRIPT_VARIABLE,
  normalizeTranscriptPath,
  openTranscript,
  transcriptMetaPath,
};
