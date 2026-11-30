// Cursor's own workspace setting depends on an account feature. Apply the
// filesystem boundary to the entire CLI and its children before it sees a prompt.
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";

function within(file, directory) {
  return file === directory || file.startsWith(directory + path.sep);
}

export function restrictedCursorCommand(binary, args, { root, repository, callerHome }) {
  binary = realpathSync(binary);
  const execPath = realpathSync(process.execPath);
  const repo = realpathSync(repository);
  const home = realpathSync(callerHome);
  const versionDir = path.dirname(binary);
  // Grant the installed, versioned Cursor distribution, never an arbitrary
  // override's parent (which may be the checkout or the user's home).
  const distribution = path.dirname(versionDir) === path.join(home, ".local/share/cursor-agent/versions")
    && path.basename(binary) === "cursor-agent" ? [versionDir] : [];
  const mac = process.platform === "darwin";
  const runtimeDirs = mac
    ? ["/System/Library", "/usr/lib", "/usr/bin", "/bin", "/usr/share/icu", "/Library/Apple/System/Library"]
    : ["/usr/bin", "/usr/lib", "/usr/lib64", "/usr/share/zoneinfo", "/usr/share/ca-certificates", "/etc/ssl/certs"];
  const directories = [...runtimeDirs.filter(existsSync), ...distribution];
  if (directories.some(dir => within(repo, dir) || within(home, dir) || within(dir, repo))) {
    throw new Error("Cursor isolation incomplete: checkout or home overlaps a runtime directory.");
  }
  const libraries = process.report.getReport().sharedObjects.filter(file =>
    path.isAbsolute(file) && /(?:\.dylib|\.so(?:\.[0-9.]+)?)$/.test(file) && existsSync(file)).map(file => realpathSync(file));
  const libraryAliases = new Set();
  const tlsFiles = ["/etc/ssl/openssl.cnf", "/etc/ssl/cert.pem"];
  // Homebrew's Node loads OpenSSL's configuration from the formula prefix.
  for (const library of libraries) {
    const brew = library.match(/^(\/opt\/homebrew|\/usr\/local)\/Cellar\//);
    if (brew) libraryAliases.add(path.join(brew[1], "opt"));
    const match = library.match(/^(\/opt\/homebrew|\/usr\/local)\/Cellar\/(openssl(?:@[\d.]+)?)\//);
    if (match) {
      const config = path.join(match[1], "etc", match[2]);
      tlsFiles.push(path.join(config, "openssl.cnf"), path.join(config, "cert.pem"));
    }
  }
  const files = [...new Set([binary, execPath, ...libraries, ...tlsFiles.filter(existsSync).map(file => realpathSync(file))])].filter(file => !directories.some(dir => within(file, dir)));
  const writable = [path.join(root, "home"), path.join(root, "tmp")];
  const workspace = path.join(root, "workspace");
  if (mac) {
    const literal = file => `(literal ${JSON.stringify(file)})`;
    const subpath = dir => `(subpath ${JSON.stringify(dir)})`;
    const ancestors = new Set(["/etc", "/tmp", "/var"]);
    for (const file of [...directories, ...files, workspace, ...writable]) {
      for (let parent = path.dirname(file); parent !== "/"; parent = path.dirname(parent)) ancestors.add(parent);
    }
    const metadataDirs = [...libraryAliases, ...new Set(libraries.map(file => path.dirname(file)))];
    const metadataPaths = Array.from(ancestors, literal).concat(metadataDirs.map(subpath));
    const profile = [
      "(version 1)", "(deny default)", '(import "dyld-support.sb")',
      "(allow process-exec process-fork sysctl-read)",
      `(allow file-read-metadata ${metadataPaths.join(" ")})`,
      "(allow signal (target self))",
      "(allow mach-lookup (global-name \"com.apple.system.logger\") (global-name \"com.apple.SystemConfiguration.configd\") (global-name \"com.apple.trustd.agent\") (global-name \"com.apple.networkd\") (global-name \"com.apple.system.opendirectoryd.libinfo\"))",
      "(allow network-outbound (remote ip) (literal \"/private/var/run/mDNSResponder\"))",
      `(allow file-read* file-map-executable ${[...directories.map(subpath), ...files.map(literal)].join(" ")})`,
      '(allow file-read* (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom") (literal "/dev/zero") (literal "/private/var/run/resolv.conf") (literal "/private/etc/hosts") (literal "/private/etc/localtime"))',
      `(allow file-read* ${subpath(workspace)})`,
      `(allow file-read* file-write* ${writable.map(subpath).join(" ")} (literal "/dev/null"))`,
    ].join("\n");
    return { command: "/usr/bin/sandbox-exec", args: ["-p", profile, binary, ...args] };
  }
  if (process.platform !== "linux" || !existsSync("/usr/bin/bwrap")) {
    throw new Error("Cursor isolation incomplete: restricted reviews require Seatbelt on macOS or /usr/bin/bwrap on Linux.");
  }
  const mounts = [...directories, ...files, workspace].flatMap(file => ["--ro-bind", file, file]);
  // Some distributions merge /bin and /lib into /usr, others keep separate directories.
  for (const dir of ["/bin", "/lib", "/lib64"]) {
    if (!existsSync(dir)) continue;
    const resolved = realpathSync(dir);
    mounts.push(...(resolved === dir ? ["--ro-bind", dir, dir] : ["--symlink", resolved, dir]));
  }
  for (const file of ["/etc/resolv.conf", "/etc/hosts", "/etc/nsswitch.conf", "/etc/ld.so.cache", "/etc/localtime", "/etc/pki/tls/certs/ca-bundle.crt"]) {
    if (existsSync(file)) mounts.push("--ro-bind", file, file);
  }
  return { command: "/usr/bin/bwrap", args: ["--unshare-all", "--share-net", "--die-with-parent", "--new-session",
    "--cap-drop", "ALL", "--proc", "/proc", "--dev", "/dev", ...mounts,
    ...writable.flatMap(dir => ["--bind", dir, dir]), "--chdir", workspace, "--", binary, ...args] };
}
