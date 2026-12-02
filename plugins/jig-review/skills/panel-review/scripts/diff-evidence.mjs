const MAX_FILE_PATCH_BYTES = 2 * 1024 * 1024;
const HEADERS = ["diff --git ", "diff --cc ", "diff --combined "].map((text) => Buffer.from(text));
const PATCH_METADATA = ["index ", "old mode ", "new mode ", "new file mode ", "deleted file mode ",
  "similarity index ", "dissimilarity index ", "rename from ", "rename to ", "copy from ", "copy to ", "Binary files "];
const PREFIX_BYTES = Math.max(...[...HEADERS, ...PATCH_METADATA].map(prefix => prefix.length));

export function credentialPath(name) {
  return name.split("/").some(component => component.startsWith(".env"));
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

export { captureDiff };
