import { closeSync, constants, fstatSync, openSync, readSync, writeFileSync } from "node:fs";
import path from "node:path";
import { incompleteReviewEvidence } from "./review-evidence.mjs";

// Receipts name controller artifacts, which may live outside the checkout.
// Keep the evidence window bounded even if a source log grows during copying.
export function stageValidationLogs(paths, workspace) {
  const staged = new Map();
  let remaining = 4 * 1024 * 1024;
  for (const source of new Set(paths ?? [])) {
    if (!path.isAbsolute(source)) throw new Error("Expected an absolute validation log path.");
    if (remaining <= 0 || staged.size >= 256) throw incompleteReviewEvidence("Validation logs exceed the Cursor evidence budget.");
    const fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) throw new Error("Validation log must be a regular file.");
      const limit = Math.min(remaining, 1024 * 1024);
      const bytes = Buffer.alloc(limit + 1);
      let size = 0;
      while (size < bytes.length) {
        const count = readSync(fd, bytes, size, bytes.length - size, null);
        if (!count) break;
        size += count;
      }
      const copy = path.join(workspace, `validation-${staged.size + 1}.log`);
      const content = bytes.subarray(0, Math.min(size, limit));
      writeFileSync(copy, size > limit ? Buffer.concat([content, Buffer.from("\n[Validation log truncated for review]\n")]) : content,
        { flag: "wx", mode: 0o600 });
      remaining -= content.length;
      staged.set(source, copy);
    } finally { closeSync(fd); }
  }
  return staged;
}
