import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const PAGE_BYTES = 16 * 1024;
const MAX_EVIDENCE_BYTES = 16 * 1024 * 1024;
const MAX_EVIDENCE_PAGES = 2048;
const MAX_FILE_PATCH_BYTES = 2 * 1024 * 1024;
const HEADERS = ["diff --git ", "diff --cc ", "diff --combined "].map((text) => Buffer.from(text));
const PATCH_METADATA = ["index ", "old mode ", "new mode ", "new file mode ", "deleted file mode ",
  "similarity index ", "dissimilarity index ", "rename from ", "rename to ", "copy from ", "copy to ", "Binary files "];
const PREFIX_BYTES = Math.max(...[...HEADERS, ...PATCH_METADATA].map(prefix => prefix.length));
const EVIDENCE_PREFIX = "jig-review-evidence-";
// A live store renews its directory's time several times within this age, so a
// directory this old has no live owner.
const STALE_EVIDENCE_MS = 24 * 60 * 60 * 1000;
const COVERAGE_OPEN = "<review-coverage>";
const COVERAGE_CLOSE = "</review-coverage>";

export function credentialPath(name) {
  return /(?:^|\/)\.env/i.test(name);
}

// Git C-quotes control characters and quotes, but always spells path
// separators and ".env" literally. Keep other bytes in their display form.
function unquote(name) {
  return name.startsWith('"') && name.endsWith('"') ? name.slice(1, -1) : name;
}

function patchPaths(patch) {
  const nl = patch.indexOf(10);
  const header = patch.subarray(0, nl < 0 ? patch.length : nl).toString("utf8");
  const combined = /^diff --(?:cc|combined) (.+)$/.exec(header);
  if (combined) return [unquote(combined[1])];
  if (header.startsWith("Submodule ") && nl === patch.length - 1) {
    const summary = /^Submodule (.+) (?:[0-9a-f]+\.{2,3}[0-9a-f]+.*|contains (?:untracked|modified) content)$/.exec(header);
    return summary && [summary[1]];
  }
  if (!header.startsWith("diff --git ")) return null;
  const names = header.slice("diff --git ".length);
  const fromQuote = names.startsWith('"') ? '"' : "";
  const toQuote = names.endsWith('"') ? '"' : "";
  const prefix = fromQuote + "a/";
  if (!names.startsWith(prefix)) return null;
  const paths = names.slice(prefix.length, names.length - toQuote.length);
  const separator = fromQuote + " " + toQuote + "b/";
  let split = paths.indexOf(separator);
  if (split < 0) return null;
  if (split !== paths.lastIndexOf(separator)) {
    // A literal " b/" can occur inside an unquoted filename. The two sides
    // have equal length except for the names in Git's rename/copy record.
    // An inline submodule diff prepends the same directory to both names.
    const moved = /^(rename|copy) from (.+)\n\1 to (.+)$/m.exec(patch.toString("utf8"));
    const difference = moved ? unquote(moved[2]).length - unquote(moved[3]).length : 0;
    split = (paths.length - separator.length + difference) / 2;
    if (!Number.isInteger(split) || !paths.startsWith(separator, split)) return null;
  }
  const from = paths.slice(0, split), to = paths.slice(split + separator.length);
  return from && to ? [from, to] : null;
}

// Frame Git's patch stream without buffering entire lines: generated files may
// contain a single line larger than the evidence budget. Diff content lines
// carry a context/addition/deletion prefix, so they cannot impersonate headers.
function captureDiff({ checkTime, accept, omit, omitEnvFiles = false, protectedFile }) {
  const filterPaths = omitEnvFiles || Boolean(protectedFile);
  let prefix = Buffer.alloc(0);
  let lineStart = true;
  let chunks = [];
  let bytes = 0;
  let header = Buffer.alloc(0);
  let readingHeader = true;
  let recognized = false;

  const append = (chunk) => {
    if (readingHeader) {
      const newline = chunk.indexOf(10);
      const end = newline < 0 ? chunk.length : newline;
      header = Buffer.concat([header, chunk.subarray(0, Math.min(end, 4096 - header.length))]);
      readingHeader = newline < 0 && header.length < 4096;
    }
    bytes += chunk.length;
    if (bytes > MAX_FILE_PATCH_BYTES) chunks = null;
    else chunks.push(Buffer.from(chunk));
  };

  const emitPatch = () => {
    const label = JSON.stringify(header.toString("utf8"));
    if (filterPaths && !recognized) return omit("unrecognized Git patch framing; content omitted");
    if (!chunks) return omit(`${label}: file patch omitted (${bytes} bytes exceeds ${MAX_FILE_PATCH_BYTES}-byte limit)`);
    const patch = Buffer.concat(chunks, bytes);
    if (filterPaths) {
      const paths = patchPaths(patch);
      if (!paths) return omit("unrecognized Git patch header; content omitted");
      // Git C-escapes some names. An ambiguous spelling cannot authorize a
      // host-protected patch. Include both sides of renames and copies.
      if (protectedFile && paths.some(name => /[\\\ufffd]/.test(name) || protectedFile(name))) {
        return omit("file patch omitted under Cursor host read policy");
      }
      if (omitEnvFiles && paths.some(credentialPath)) return omit(`${label}: credential-file patch excluded`);
    }
    accept(patch, label);
  };

  const finishPatch = () => {
    if (!bytes) return;
    emitPatch();
    chunks = [];
    bytes = 0;
    header = Buffer.alloc(0);
    readingHeader = true;
  };

  const flushPrefix = () => {
    const line = prefix.toString("utf8");
    if (HEADERS.some(header => prefix.subarray(0, header.length).equals(header)) || (filterPaths && line.startsWith("Submodule "))) {
      finishPatch();
      recognized = true;
    } else if (filterPaths && !/^[ +\-@\\\n]/.test(line) && !PATCH_METADATA.some(text => line.startsWith(text))) {
      recognized = false;
    }
    append(prefix);
    prefix = Buffer.alloc(0);
    lineStart = false;
  };

  return {
    write(chunk) {
      checkTime();
      for (let offset = 0; offset < chunk.length;) {
        const newline = chunk.indexOf(10, offset);
        const end = newline < 0 ? chunk.length : newline + 1;
        if (lineStart) {
          const count = Math.min(PREFIX_BYTES - prefix.length, end - offset);
          prefix = Buffer.concat([prefix, chunk.subarray(offset, offset + count)]);
          offset += count;
          if (prefix.length === PREFIX_BYTES || (newline >= 0 && offset === end)) flushPrefix();
        } else {
          append(chunk.subarray(offset, end));
          offset = end;
        }
        if (newline >= 0 && offset === end) lineStart = true;
      }
    },
    end() {
      checkTime();
      if (prefix.length) flushPrefix();
      finishPatch();
    },
  };
}

// A killed adapter cannot remove its evidence, which holds repository source.
// Each adapter process removes what earlier ones left behind when it starts.
// Age alone decides: a process ID proves nothing about a reviewer running in
// another process namespace. The age is the time since the directory itself
// last changed: when its adapter last added or removed a file there, or last
// renewed it while the review was still running.
// Creating a store never sweeps, so only a process that is itself a review run
// deletes anything outside its own directory.
function sweepStaleEvidence(root = os.tmpdir(), now = Date.now()) {
  const removed = [];
  let names;
  try {
    names = readdirSync(root);
  } catch {
    return removed;
  }
  const user = process.getuid?.();
  for (const name of names) {
    if (!name.startsWith(EVIDENCE_PREFIX)) continue;
    const directory = path.join(root, name);
    try {
      const stat = lstatSync(directory);
      if (!stat.isDirectory() || (user != null && stat.uid !== user)) continue;
      if (now - stat.mtimeMs < STALE_EVIDENCE_MS) continue;
      rmSync(directory, { recursive: true, force: true });
      removed.push(directory);
    } catch {
      // Another run may be removing the same directory.
    }
  }
  return removed;
}

// Capture limitations name repository paths, which may hold line breaks. The
// coverage notes and the prompt's instructions are the adapter's own lines, so
// repository text placed among them stays on one.
function singleLine(text) {
  return String(text).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

// The tag pair whose closing tag is the last text before `end`: that tag and
// the last opening tag before it.
function coverageTagsBefore(report, end) {
  while (end > 0 && /\s/.test(report[end - 1])) end -= 1;
  const close = end - COVERAGE_CLOSE.length;
  if (close < 0 || !report.startsWith(COVERAGE_CLOSE, close)) return null;
  const open = report.lastIndexOf(COVERAGE_OPEN, close);
  if (open < 0) return null;
  return { index: open, body: report.slice(open + COVERAGE_OPEN.length, close).trim() };
}

// The coverage statement that ends at `end`: a tag pair with nothing but JSON
// between the tags. Anything else between them is the report's own text, where
// the tags are mentioned in prose or in quoted repository code, or where a
// reviewer left out its opening tag, so no statement ends there and nothing is
// removed.
function coverageStatementBefore(report, end) {
  const tags = coverageTagsBefore(report, end);
  if (!tags) return null;
  try {
    return { index: tags.index, value: JSON.parse(tags.body) };
  } catch {
    return null;
  }
}

// The coverage statement ends the report. A reviewer states its coverage once:
// statements that end where the final one begins leave the report with it, and
// `repeated` tells the caller that none of them counts.
function trailingCoverage(report) {
  const last = coverageStatementBefore(report, report.length);
  if (!last) return null;
  let index = last.index;
  for (;;) {
    const earlier = coverageStatementBefore(report, index);
    if (!earlier) break;
    index = earlier.index;
  }
  return { index, value: last.value, repeated: index !== last.index };
}

// A reply made up solely of coverage tags carries no report body, even if
// their contents are malformed.
export function reportBody(text, footer = trailingCoverage(text)) {
  const report = footer ? text.slice(0, footer.index).trim() : text;
  let end = report.length;
  for (let tags = coverageTagsBefore(report, end); tags; tags = coverageTagsBefore(report, end)) end = tags.index;
  return report.slice(0, end).trim() ? report : "";
}

// Provider formatting failures may improve on the controller's next attempt.
// Keep quoted model text and metadata out of provider error classification.
function responseError(message) {
  return Object.assign(new Error(message), { providerError: "", reportError: true });
}

// Each page fits ordinary Read tool line/size limits, including very long diff
// lines. Concatenating textFragments, then successive pages, restores the patch.
class ReviewEvidence {
  constructor({ deadlineAt, signal, maxBytes = MAX_EVIDENCE_BYTES, renewMs = STALE_EVIDENCE_MS / 4, requireReceipts = false, isolatedWorkspace = false, omitEnvFiles = false } = {}) {
    this.root = mkdtempSync(path.join(os.tmpdir(), EVIDENCE_PREFIX));
    if (isolatedWorkspace) this.root = realpathSync(this.root);
    this.directory = isolatedWorkspace ? path.join(this.root, "workspace") : this.root;
    if (isolatedWorkspace) mkdirSync(this.directory, { mode: 0o700 });
    this.deadlineAt = deadlineAt;
    this.signal = signal;
    this.maxBytes = maxBytes;
    this.bytes = 0;
    this.receipts = new Map();
    this.limitations = new Set();
    this.required = requireReceipts;
    this.omitEnvFiles = omitEnvFiles;
    // Delimits verbatim untracked files in pages. File content was written
    // before this run chose the token, so it cannot imitate a boundary.
    this.boundary = randomBytes(8).toString("hex");
    // The files here that hold repository source: every page, the manifest,
    // and whatever an adapter names through sourcePath().
    this.sourceFiles = new Set();
    // A review's timeout has no upper bound, so a review may outlast the stale
    // age with nothing new written here. Renewing the directory's time keeps
    // another adapter's startup sweep from removing evidence still in use.
    this.renewal = setInterval(() => {
      try {
        const now = new Date();
        utimesSync(this.root, now, now);
      } catch {
        // Already removed.
      }
    }, renewMs);
    this.renewal.unref();
    this.cleanup = () => {
      clearInterval(this.renewal);
      try {
        rmSync(this.root, { recursive: true, force: true });
      } finally {
        process.removeListener("exit", this.cleanup);
        signal?.removeEventListener("abort", this.discardSource);
      }
    };
    // Cancellation removes the source before provider termination starts, so a
    // supervisor that kills this process during that wait leaves none behind.
    // The provider is still running then: what it owns here, such as Codex's
    // private home and the link to its credentials, stays until cleanup(). And
    // nothing here may throw, because an exception in an abort listener ends
    // the process before it has stopped the provider.
    this.discardSource = () => {
      for (const file of this.sourceFiles) {
        try {
          rmSync(file, { force: true });
        } catch {
          // cleanup() removes the directory once the provider has stopped.
        }
      }
      try {
        if (isolatedWorkspace) rmSync(this.root, { recursive: true, force: true });
        else rmdirSync(this.directory);
      } catch {
        // Not empty: the provider's own files are still in use.
      }
    };
    process.once("exit", this.cleanup);
    signal?.addEventListener("abort", this.discardSource, { once: true });
    chmodSync(this.directory, 0o700);
  }

  // The path of a file in this directory that will hold repository source, such
  // as a prompt. It goes with the pages at the first cancellation signal.
  sourcePath(name) {
    const file = path.join(this.directory, name);
    this.sourceFiles.add(file);
    return file;
  }

  checkTime() {
    if (this.signal?.aborted) throw this.signal.reason ?? new Error("Evidence capture cancelled");
    if (this.deadlineAt != null && Date.now() >= this.deadlineAt) {
      throw Object.assign(new Error("Evidence capture exceeded the adapter deadline"), { timedOut: true });
    }
  }

  start(section) {
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let pending = Buffer.alloc(0);
    let part = 0;
    let failed = false;
    const omit = (reason) => {
      failed = true;
      this.required = true;
      this.limitations.add(`${section}: ${reason}`);
      return Object.assign(new Error(reason), { evidenceLimit: true });
    };
    const flush = (final = false) => {
      if (!pending.length && !final) return;
      if (this.receipts.size >= MAX_EVIDENCE_PAGES) throw omit("evidence page limit reached");
      let text;
      try {
        text = decoder.decode(pending, { stream: !final });
      } catch {
        throw omit("non-UTF-8 evidence omitted");
      }
      pending = Buffer.alloc(0);
      if (!text) return;
      const id = `page-${String(this.receipts.size + 1).padStart(4, "0")}`;
      const receipt = randomBytes(12).toString("hex");
      const textFragments = [];
      for (let offset = 0; offset < text.length; offset += 200) {
        textFragments.push(text.slice(offset, offset + 200));
      }
      writeFileSync(this.sourcePath(`${id}.json`), JSON.stringify({
        id, section, part: ++part, textFragments, receipt,
      }, null, 2), { encoding: "utf8", flag: "wx", mode: 0o600 });
      this.receipts.set(id, receipt);
    };
    return {
      write: (chunk) => {
        this.checkTime();
        if (failed) return;
        for (let offset = 0; offset < chunk.length;) {
          const size = Math.min(PAGE_BYTES - pending.length, chunk.length - offset,
            this.maxBytes - this.bytes);
          if (size <= 0) {
            flush();
            throw omit("evidence byte limit reached");
          }
          pending = Buffer.concat([pending, chunk.subarray(offset, offset + size)]);
          offset += size;
          this.bytes += size;
          if (pending.length === PAGE_BYTES) flush();
        }
      },
      end: () => {
        this.checkTime();
        if (!failed) flush(true);
      },
    };
  }

  add(section, text) {
    if (!text) return;
    const stream = this.start(section);
    try {
      stream.write(Buffer.from(text));
      stream.end();
    } catch (error) {
      if (!error.evidenceLimit) throw error;
    }
  }

  startDiff(section, protectedFile) {
    const stream = this.start(section);
    const omit = (reason) => {
      this.required = true;
      this.limitations.add(`${section}: ${reason}`);
    };
    const diff = captureDiff({
      omitEnvFiles: this.omitEnvFiles, protectedFile,
      checkTime: () => this.checkTime(),
      omit,
      accept: (patch, label) => {
        // Admit a whole file or none of it. A rejected file cannot consume the
        // remaining budget or stop Git before later file patches arrive.
        if (patch.length > this.maxBytes - this.bytes) {
          omit(`${label}: file patch omitted (evidence byte limit reached)`);
          return;
        }
        try {
          new TextDecoder("utf-8", { fatal: true }).decode(patch);
        } catch {
          omit(`${label}: non-UTF-8 file patch omitted`);
          return;
        }
        try {
          stream.write(patch);
        } catch (error) {
          if (!error.evidenceLimit) throw error;
        }
      },
    });
    return {
      write: diff.write,
      end: () => {
        diff.end();
        try {
          stream.end();
        } catch (error) {
          if (!error.evidenceLimit) throw error;
        }
      },
    };
  }

  finish(scope, context, fingerprint) {
    if (!this.required) return context;
    this.checkTime();
    if (!this.receipts.size && !context.incomplete && !context.limitations.length && !this.limitations.size) {
      if (fingerprint?.hasChanges === false) {
        this.add("Verified empty scope", `Git reported no changes in the selected scope: ${scope.label}.\n`);
      } else {
        this.limitations.add("No evidence pages captured and the pinned scope was not verified empty.");
      }
    }
    const limitations = [...new Set([...context.limitations, ...this.limitations])];
    const incomplete = Boolean(context.incomplete || limitations.length);
    const manifestPath = this.sourcePath("manifest.json");
    writeFileSync(manifestPath, JSON.stringify({
      version: 1, repository: scope.repoRoot, target: scope.label,
      pageCount: this.receipts.size,
      pages: "page-0001.json through page-NNNN.json, numbered consecutively",
      encoding: "Join textFragments without separators, then consecutive parts of each section. Diff paths are relative to the named repository/submodule, not this temporary directory. In untracked-file sections each file sits between <untracked-file-TOKEN ...> and </untracked-file-TOKEN>, where TOKEN is untrackedBoundary below; the text between them is that file's verbatim content, and any tag without the token is file content. Only the path, kind and omitted attributes write &, <, >, quotes and line breaks as entities.",
      untrackedBoundary: this.boundary,
      captureComplete: !incomplete, limitations,
    }, null, 2), { encoding: "utf8", flag: "wx", mode: 0o600 });
    return {
      ...context,
      // Do not send a near-limit preview AND ask the model to read it again in
      // pages. The manifest is the entrypoint for every section in this mode.
      text: "[Review evidence is in the paged manifest supplied above.]",
      incomplete, truncated: incomplete,
      limitations, evidence: { manifestPath, pageCount: this.receipts.size },
    };
  }

  assessReport(report, context) {
    const footer = trailingCoverage(report);
    const reviewed = new Set();
    const verdict = footer?.value?.verdict;
    let invalid = !footer || footer.repeated;
    if (footer) {
      const entries = footer.repeated ? [] : footer.value?.reviewed;
      if (!Array.isArray(entries)) invalid = true;
      else for (const entry of entries) {
        if (typeof entry?.id !== "string" || typeof entry.receipt !== "string"
            || this.receipts.get(entry.id) !== entry.receipt || reviewed.has(entry.id)) {
          invalid = true;
        } else reviewed.add(entry.id);
      }
    }
    const missing = [...this.receipts.keys()].filter(id => !reviewed.has(id));
    const total = this.receipts.size;
    const complete = reviewed.size > 0 && !missing.length && !invalid && !context.incomplete;
    const coverage = complete ? "reviewer-attested" : reviewed.size ? "limited" : "none";
    return { body: reportBody(report, footer), verdict, coverage, reviewed: reviewed.size, total, invalid, missing, context };
  }

  structuredReport(report, context) {
    requireCompleteCapture(context);
    if (!context.evidence) return report;
    const assessment = this.assessReport(report, context);
    if (!assessment.body) throw responseError("Reviewer returned coverage without a review report.");
    if (assessment.coverage !== "reviewer-attested") throw responseError("Structured review requires complete valid coverage receipts.");
    return assessment.body;
  }

  annotateReport(report, context) {
    if (!context.evidence) {
      // Inline evidence has no page receipts. What capture omitted is the one
      // coverage fact the adapter knows, so state it rather than rely on the
      // reviewer to repeat the notice from its prompt.
      if (!context.incomplete) return report;
      const limitations = context.limitations?.length ? context.limitations.map(singleLine).join("; ") : "capture omitted part of the scope";
      return `${report}\n\nEvidence coverage: limited; inline evidence was captured with omissions.\nCapture limitations: ${limitations}.`;
    }
    const assessment = this.assessReport(report, context);
    if (!assessment.body) throw responseError("Reviewer returned coverage without a review report.");
    return annotatedReport(assessment);
  }
}

export function incompleteReviewEvidence(message) {
  return Object.assign(new Error(message), { code: "INCOMPLETE_REVIEW_EVIDENCE" });
}

export function requireCompleteCapture(context) {
  if (context.incomplete) throw incompleteReviewEvidence("Incomplete review evidence cannot produce a complete structured review.");
}

// Structured assignments define success/refusal in their result schema. Panel
// reports use the footer verdict. Both consume the same receipt assessment.
export function reviewResult(assessment, parseReport) {
  const { body, verdict, coverage, reviewed, total, context } = assessment;
  if (!body) throw responseError("Reviewer returned coverage without a review report.");
  if (parseReport) {
    const result = parseReport(body);
    if (result?.error !== undefined) return result;
    requireCompleteCapture(context);
    if (!context.evidence) throw responseError("Structured review requires a paged evidence manifest.");
    if (coverage !== "reviewer-attested") throw responseError("No review: structured review requires complete valid coverage receipts.");
    return result;
  }
  if (!reviewed) throw responseError(`No review: evidence coverage limited; 0/${total} pages verified.`);
  if (!["clean", "findings"].includes(verdict)) throw responseError("No review: missing completion verdict or reviewer refused the assignment.");
  return annotatedReport(assessment);
}

function annotatedReport({ body, coverage, reviewed, total, invalid, missing, context }) {
  const notes = [
    `Evidence coverage: ${coverage === "none" ? "limited" : coverage}; ${reviewed}/${total} pages reported reviewed with valid receipts.`,
    "Receipts attest page access and the reviewer's coverage claim, not review quality. Scope fingerprint status is separate.",
  ];
  if (invalid) notes.push("Coverage receipt missing or invalid; complete coverage is not verified.");
  if (missing.length) notes.push(`Pages without review attestation: ${missing.join(", ")}.`);
  if (context.limitations.length) notes.push(`Capture limitations: ${context.limitations.map(singleLine).join("; ")}.`);
  return `${body}\n\n${notes.join("\n")}`;
}

export { ReviewEvidence, singleLine, sweepStaleEvidence };
