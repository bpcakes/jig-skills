import { realpathSync } from "node:fs";
import { lstat, opendir } from "node:fs/promises";
import { userInfo } from "node:os";
import path from "node:path";
import { runCommand } from "./review-context.mjs";
import { cursorReleaseDirectory } from "./provider-launch.mjs";
import { remainingAdapterTime } from "./adapter-runtime.mjs";

// Names printed by Darwin ls -le. Inheritance flags do not themselves
// grant any operation. Unknown grants cannot establish a read-only ACL.
const readOnlyAclRights = new Set(["read", "list", "execute", "search", "readattr", "readextattr",
  "readsecurity", "synchronize", "file_inherit", "directory_inherit", "limit_inherit", "only_inherit"]);

// macOS ACLs can grant writes independently of POSIX permission bits. Paths
// are already lstat-checked, and ls prints escaped names under the C locale.
async function permitsOnlyOwnerWrites(paths, { signal, deadlineAt }) {
  if (process.platform !== "darwin") return true;
  const result = await runCommand("/bin/ls", ["-dlebn", ...paths], {
    env: { LC_ALL: "C" }, signal, timeoutMs: Math.min(1000, remainingAdapterTime(deadlineAt)),
    killGraceMs: 0, stdioDrainMs: 0, maxBuffer: 1024 * 1024,
  });
  return result.stdout.toString("utf8").split("\n").every(line => {
    if (!/^\s*\d+:/.test(line)) return true;
    const entry = /\s(allow|deny) (\S+)$/.exec(line);
    return entry && (entry[1] === "deny" || entry[2].split(",").every(right => readOnlyAclRights.has(right)));
  });
}

async function privatelyInstalled(release, account, runtime) {
  const home = realpathSync(account.homedir);
  const bin = path.join(home, ".local/bin");
  const privatelyOwned = stat => (stat.uid === account.uid || stat.uid === 0) && !(stat.mode & 0o022);
  const paths = [bin];
  for (let dir = release; ; dir = path.dirname(dir)) {
    paths.push(dir);
    if (dir === home) break;
  }
  for (const dir of paths) {
    const stat = await lstat(dir);
    if (!stat.isDirectory() || !privatelyOwned(stat)) return false;
  }

  // Validate each directory before descending. The launcher, runtime, JS,
  // and dynamically loaded modules must all live in this protected tree.
  const directories = [release];
  while (directories.length) {
    const dir = directories.pop();
    for await (const entry of await opendir(dir)) {
      runtime.signal?.throwIfAborted();
      remainingAdapterTime(runtime.deadlineAt);
      const file = path.join(dir, entry.name);
      const stat = await lstat(file);
      if (!privatelyOwned(stat)) return false;
      if (stat.isDirectory()) directories.push(file);
      else if (!stat.isFile()) return false;
      paths.push(file);
      if (paths.length >= 128 && !await permitsOnlyOwnerWrites(paths.splice(0), runtime)) return false;
    }
  }
  return !paths.length || await permitsOnlyOwnerWrites(paths, runtime);
}

export async function canBorrowCursorLogin(executable, runtime, account) {
  try {
    account ??= userInfo();
    const release = cursorReleaseDirectory(executable, account);
    return release !== null && realpathSync(path.join(account.homedir, ".local/bin/cursor-agent")) === executable
      && await privatelyInstalled(release, account, runtime);
  } catch (error) {
    if (runtime.signal?.aborted || error.timedOut) throw error;
    return false;
  }
}
