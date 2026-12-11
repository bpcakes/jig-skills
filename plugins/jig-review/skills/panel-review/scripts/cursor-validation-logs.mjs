import { writeFileSync } from "node:fs";
import path from "node:path";
import { pinReviewFile, readPinnedFile } from "./review-input.mjs";
import { incompleteReviewEvidence } from "./review-evidence.mjs";

// Receipts name controller artifacts, which may live outside the checkout.
// Keep the evidence window bounded even if a source log grows during copying.
export function pinValidationLogs(paths) {
  const unique = [...new Set(paths ?? [])];
  if (unique.length > 256) throw incompleteReviewEvidence("Validation logs exceed the Cursor evidence budget.");
  return unique.map(source => {
    if (!path.isAbsolute(source)) throw new Error("Expected an absolute validation log path.");
    return pinReviewFile(source, { followFinalLink: false });
  });
}

export function stageValidationLogs(files, workspace) {
  const staged = new Map();
  let remaining = 4 * 1024 * 1024;
  for (const file of files) {
    if (remaining <= 0) throw incompleteReviewEvidence("Validation logs exceed the Cursor evidence budget.");
    const limit = Math.min(remaining, 1024 * 1024);
    const bytes = readPinnedFile(file, limit);
    const copy = path.join(workspace, `validation-${staged.size + 1}.log`);
    const content = bytes.subarray(0, limit);
    writeFileSync(copy, content, { flag: "wx", mode: 0o600 });
    remaining -= content.length;
    staged.set(file.source, { path: copy, retainedBytes: content.length, truncated: bytes.length > limit });
  }
  return staged;
}
