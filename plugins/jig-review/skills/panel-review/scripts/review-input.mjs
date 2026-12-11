import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";

// Preserve kernel traversal of symlink/.. and bind authorization and reading
// to the same regular file, even if the original name is later redirected.
export function pinReviewFile(source, { followFinalLink = true } = {}) {
  if (!followFinalLink && lstatSync(source).isSymbolicLink()) throw new Error("Validation log must be a regular file.");
  const path = realpathSync.native(source);
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile()) throw new Error("Review input must be a regular file.");
  return { source, path, dev: stat.dev, ino: stat.ino };
}

export function readPinnedFile(file, maximumBytes) {
  const fd = openSync(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.dev !== file.dev || stat.ino !== file.ino || realpathSync.native(file.path) !== file.path) {
      throw new Error("Review input changed after selection.");
    }
    return readBoundedFile(fd, maximumBytes);
  } finally { closeSync(fd); }
}

// One lookahead byte distinguishes an exact fit from truncated content.
export function readBoundedFile(fileDescriptor, maximumBytes) {
  const chunks = [];
  let totalBytes = 0;
  while (totalBytes <= maximumBytes) {
    const chunk = Buffer.alloc(Math.min(16 * 1024, maximumBytes + 1 - totalBytes));
    const bytesRead = readSync(fileDescriptor, chunk, 0, chunk.length, null);
    if (bytesRead === 0) break;
    chunks.push(chunk.subarray(0, bytesRead));
    totalBytes += bytesRead;
  }
  return Buffer.concat(chunks, totalBytes);
}
