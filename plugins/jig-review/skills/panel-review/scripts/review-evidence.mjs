import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { captureDiff } from "./diff-evidence.mjs";

const PAGE_BYTES = 16 * 1024;
const MAX_EVIDENCE_BYTES = 16 * 1024 * 1024;
const MAX_EVIDENCE_PAGES = 2048;

// Provider formatting failures may improve on the controller's next attempt.
// Keep quoted model text and metadata out of provider error classification.
function responseError(message) {
  return Object.assign(new Error(message), { providerError: "", reportError: true });
}

// Anchor the trailer at the last opening tag. Findings may quote the prompt
// or a repository file containing an earlier example of the same protocol.
function coverageFooter(report) {
  const end = report.trimEnd();
  const start = end.lastIndexOf("<review-coverage>");
  if (start < 0 || !end.endsWith("</review-coverage>")) return null;
  return { start, json: end.slice(start + "<review-coverage>".length, -"</review-coverage>".length) };
}

// Each page fits ordinary Read tool line/size limits, including very long diff
// lines. Concatenating textFragments, then successive pages, restores the patch.
class ReviewEvidence {
  constructor({ deadlineAt, signal, maxBytes = MAX_EVIDENCE_BYTES, requireReceipts = false, isolatedWorkspace = false, omitEnvFiles = false } = {}) {
    this.root = mkdtempSync(path.join(os.tmpdir(), "jig-review-evidence-"));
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
    this.cleanup = () => {
      rmSync(this.root, { recursive: true, force: true });
      process.removeListener("exit", this.cleanup);
    };
    process.once("exit", this.cleanup);
    chmodSync(this.directory, 0o700);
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
      writeFileSync(path.join(this.directory, `${id}.json`), JSON.stringify({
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
    const manifestPath = path.join(this.directory, "manifest.json");
    writeFileSync(manifestPath, JSON.stringify({
      version: 1, repository: scope.repoRoot, target: scope.label,
      pageCount: this.receipts.size,
      pages: "page-0001.json through page-NNNN.json, numbered consecutively",
      encoding: "Join textFragments without separators, then consecutive parts of each section. Diff paths are relative to the named repository/submodule, not this temporary directory.",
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
    const match = coverageFooter(report);
    const reviewed = new Set();
    let verdict;
    let invalid = !match;
    if (match) {
      try {
        const footer = JSON.parse(match.json);
        verdict = footer.verdict;
        const entries = footer.reviewed;
        if (!Array.isArray(entries)) throw new Error("Missing reviewed pages");
        for (const entry of entries) {
          if (typeof entry?.id !== "string" || typeof entry.receipt !== "string"
              || this.receipts.get(entry.id) !== entry.receipt || reviewed.has(entry.id)) {
            invalid = true;
          } else reviewed.add(entry.id);
        }
      } catch { invalid = true; }
      report = report.slice(0, match.start).trim();
    }
    const missing = [...this.receipts.keys()].filter(id => !reviewed.has(id));
    const total = this.receipts.size;
    const complete = reviewed.size > 0 && !missing.length && !invalid && !context.incomplete;
    const coverage = complete ? "reviewer-attested" : reviewed.size ? "limited" : "none";
    return { body: report, verdict, coverage, reviewed: reviewed.size, total, invalid, missing, context };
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
  const { body, verdict, coverage, reviewed, total, invalid, missing, context } = assessment;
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
  const notes = [
    `Evidence coverage: ${coverage}; ${reviewed}/${total} pages reported reviewed with valid receipts.`,
    "Receipts attest page access and the reviewer's coverage claim, not review quality. Scope fingerprint status is separate.",
  ];
  if (invalid) notes.push("Coverage receipt missing or invalid; complete coverage is not verified.");
  if (missing.length) notes.push(`Pages without review attestation: ${missing.join(", ")}.`);
  if (context.limitations.length) notes.push(`Capture limitations: ${context.limitations.join("; ")}.`);
  return `${body}\n\n${notes.join("\n")}`;
}

export { ReviewEvidence };
