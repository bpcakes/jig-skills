import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { credentialPath } from "./review-evidence.mjs";
import { credentialFilePaths, credentialFileVariables } from "./provider-launch.mjs";
import { checkGitEvidenceSources } from "./review-context.mjs";

export function readProfile(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error("Invalid Cursor profile file.");
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally { closeSync(fd); }
}

function exists(file) {
  try { lstatSync(file); return true; } catch (error) { if (error.code === "ENOENT") return false; throw error; }
}

export function assertIndependentWorkspace(directory, repository) {
  const repo = realpathSync(repository);
  for (let dir = realpathSync(directory); ; dir = path.dirname(dir)) {
    const discovered = [".git", ".mcp.json", ".cursor/mcp.json", ".cursor/hooks.json", ".cursor/cli.json",
      ".cursor/sandbox.json", ".cursor/permissions.json", ".cursor/plugins", ".cursor/rules", ".cursor/skills"];
    if (dir === repo || discovered.some(file => exists(path.join(dir, file)))) {
      throw setupError("Cursor requires a private evidence workspace outside repositories and ancestor Cursor configurations. Select a clean TMPDIR.");
    }
    if (dir === path.dirname(dir)) return;
  }
}

function setupError(message) {
  return Object.assign(new Error(message), { retryable: false });
}

function optionalPolicy(file) {
  try {
    const policy = readProfile(file);
    if (!policy || typeof policy !== "object" || Array.isArray(policy)) throw new Error();
    return policy;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw setupError(`Cannot establish Cursor host policy from ${path.basename(file)}.`);
  }
}

// sandbox.json is a separate native policy layer. Keep its file format and
// precedence. Paths interpreted against HOME or cwd must survive relocation.
function hostUserSandbox(home) {
  const policy = optionalPolicy(path.join(home, ".cursor", "sandbox.json"));
  if (!policy) return null;
  const flags = ["privateTmp", "networkAccess", "networkPolicyStrict",
    "disableTmpWrite", "enableSharedBuildCache", "captureDenies"];
  const pathLists = ["additionalReadPaths", "additionalReadonlyPaths", "additionalReadwritePaths"];
  const absolute = value => typeof value === "string" && path.isAbsolute(value);
  const assertFields = (value, names) => {
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !names.includes(key))) {
      throw setupError("Cannot preserve an unsupported Cursor sandbox.json setting in the private home.");
    }
  };
  assertFields(policy, ["type", "readBoundary", ...flags, ...pathLists, "debugOutputDir", "networkPolicy"]);
  const network = policy.networkPolicy;
  if ("networkPolicy" in policy) assertFields(network, ["version", "default", "allow", "deny", "logging"]);
  if (network && "logging" in network) assertFields(network.logging, ["decisionLogPath", "logFormat"]);
  if ((policy.type !== undefined && !["insecure_none", "workspace_readwrite", "workspace_readonly"].includes(policy.type))
      || (policy.readBoundary !== undefined && !["system", "workspace"].includes(policy.readBoundary))
      || flags.some(key => key in policy && typeof policy[key] !== "boolean")
      || (network?.default !== undefined && !["allow", "deny"].includes(network.default))
      || ["allow", "deny"].some(key => network && key in network && !(Array.isArray(network[key]) && network[key].every(rule => typeof rule === "string")))) {
    throw setupError("Invalid Cursor sandbox.json policy.");
  }
  if ((policy.debugOutputDir !== undefined && !absolute(policy.debugOutputDir))
      || (network?.logging?.decisionLogPath !== undefined && !absolute(network.logging.decisionLogPath))) {
    throw setupError("Cannot preserve a relative Cursor sandbox.json path in the private home. Use an absolute path.");
  }
  // Cursor resolves its user-file path lists against the caller's home.
  for (const key of pathLists) {
    if (!(key in policy)) continue;
    if (!Array.isArray(policy[key])) throw setupError("Invalid Cursor sandbox.json path list.");
    policy[key] = policy[key].map(value => {
      if (typeof value !== "string" || value.includes("\0")) throw setupError("Invalid Cursor sandbox.json path.");
      if (value.startsWith("file://")) {
        try { value = fileURLToPath(value); } catch { throw setupError("Invalid Cursor sandbox.json file URL."); }
      }
      return path.resolve(home, value.replace(/^~(?=$|[/\\])/, () => home));
    });
  }
  return policy;
}

// Cursor evaluates path tokens in the CLI's HOME and workspace. Materialize
// them while their original roots are still known. A wildcard-led token can
// also match an absolute path in the CLI matcher, so re-rooting it is ambiguous.
function hostPermissions(policy = {}, home, repository) {
  function relocate(rule) {
    const token = typeof rule === "string" && /^\s*(\w+)\s*\((.*)\)\s*$/.exec(rule);
    if (!token) throw setupError("Invalid Cursor host permission rule.");
    const [, tool, argument] = token;
    if (["Shell", "WebFetch", "Mcp"].includes(tool)) return rule;
    if (!["Read", "Write"].includes(tool)) throw setupError("Unsupported Cursor host permission rule.");
    const pattern = argument.trim();
    if (path.isAbsolute(pattern)) return rule;
    const fromHome = pattern === "~" || pattern.startsWith("~/");
    const root = fromHome ? home : repository;
    if (!pattern || /[\\\x00-\x1f]/.test(pattern) || /^[*?\[{!$]/.test(pattern)
        || (pattern.startsWith("~") && !fromHome) || pattern.split("/").includes("..")
        || !path.isAbsolute(root) || /[*?\[\]{}()\\\x00-\x1f]/.test(root)) {
      throw setupError("Cannot preserve a relative Cursor host file permission in the private workspace. Use an absolute path rule.");
    }
    return `${tool}(${path.join(root, fromHome ? pattern.slice(2) : pattern)})`;
  }
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) throw setupError("Invalid Cursor host permissions.");
  const { allow = [], deny = [] } = policy;
  if (!Array.isArray(allow) || !Array.isArray(deny)) throw setupError("Invalid Cursor host permission lists.");
  return { allow: allow.map(relocate), deny: [...new Set([...deny.map(relocate), "Mcp(*:*)"])] };
}

// Compare lexical paths and their real ancestors, including deleted paths
// and private copies. A case or Unicode spelling difference grants no access.
function canonicalPath(file) {
  const absolute = path.isAbsolute(file) ? file : process.cwd() + path.sep + file;
  for (let ancestor = absolute; ; ancestor = path.dirname(ancestor)) {
    try {
      return path.join(realpathSync.native(ancestor), path.relative(ancestor, absolute));
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes(error.code) || ancestor === path.dirname(ancestor)) {
        throw setupError("Cannot establish a Cursor evidence source path.");
      }
    }
  }
}

function pathForms(file) {
  return [path.resolve(file), canonicalPath(file)].map(name => name.normalize("NFD").toUpperCase());
}

function within(file, root) {
  return root === path.sep || file === root || file.startsWith(root + path.sep);
}

function overlaps(a, b) {
  return a.some(left => b.some(right => within(left, right) || within(right, left)));
}

async function hostEvidenceFilter(permissions, { roots, workspace, inputs, readRoots, ...runtime }) {
  const repositories = roots.map(pathForms);
  const denied = [];
  for (const rule of permissions.deny) {
    const read = /^\s*Read\s*\((.*)\)\s*$/.exec(rule);
    if (!read) continue;
    const pattern = read[1].trim();
    if (!path.isAbsolute(pattern) || /[\\\x00-\x1f]/.test(pattern) || pattern.split("/").includes("..")) {
      throw setupError("Cannot preserve the Cursor host read deny when staging review evidence.");
    }
    // A glob may address any descendant of its last literal ancestor.
    const components = pattern.split("/");
    const glob = components.findIndex(part => /[*?\[\]{}()!+@]/.test(part));
    const prefix = pathForms(glob < 0 ? pattern : components.slice(0, glob).join("/") || "/");
    denied.push(prefix);
  }
  if (!denied.length && !readRoots) return;
  const protectedSource = file => denied.some(prefix => overlaps(file, prefix));
  const checkDeny = file => {
    if (protectedSource(pathForms(file))) throw setupError("A Cursor host read deny overlaps a review evidence source that cannot be projected safely.");
  };
  const checkSource = file => {
    checkDeny(file);
    if (readRoots) {
      const source = canonicalPath(file);
      if (!readRoots.some(dir => within(source, dir))) {
        throw setupError("A Cursor evidence source falls outside the host workspace read boundary.");
      }
    }
  };
  checkDeny(workspace);
  for (const input of inputs) checkSource(input);
  // An isolated checkout is directly readable to a host-mode reviewer.
  if (roots.length > 1) for (const root of roots) checkDeny(root);
  try { await checkGitEvidenceSources(roots, checkSource, runtime); }
  catch (error) {
    if (runtime.signal?.aborted || error.timedOut || error.retryable === false) throw error;
    throw setupError("Cannot establish Git evidence sources under the Cursor host read policy.");
  }
  if (repositories.some(protectedSource)) return file => protectedSource(pathForms(file));
}

function restrictedPermissions(env, roots, source, config, inputs) {
  const credDirs = [".aws", ".ssh", ".config/gcloud", ".kube", ".cursor", ".claude", ".codex", ".config/cursor", ".config/Cursor", "Library/Application Support/Cursor"];
  const credFiles = [".netrc", ".claude.json"];
  const sensitivePaths = [...credDirs, ...credFiles].map(location => path.join(env.HOME, location)).concat([
    env.CLAUDE_CONFIG_DIR, env.CODEX_HOME, env.CURSOR_DATA_DIR, source,
    ...(env.XDG_CONFIG_HOME ? ["cursor", "Cursor", "gcloud"].map(dir => path.join(env.XDG_CONFIG_HOME, dir)) : [])]).filter(Boolean);
  const repositories = roots.map(pathForms);
  const documents = inputs.map(pathForms);
  if (inputs.some(credentialPath)) throw setupError("Cannot stage a credential file as Cursor review evidence.");
  const locations = new Set(sensitivePaths.flatMap(location => path.isAbsolute(location) ? [location]
    : [path.resolve(location), ...roots.map(root => path.resolve(root, location))]));
  // These operator-selected file names are inputs to the adapter's source
  // check only. They are unnecessary in the confined CLI's private profile.
  const cloudFiles = credentialFileVariables.flatMap(name => credentialFilePaths(name, env[name]).map(file => path.resolve(file)));
  for (const location of [...locations, ...cloudFiles]) {
    const protectedPath = pathForms(location);
    if (documents.some(file => overlaps(file, protectedPath))) throw setupError("Cannot stage a credential file as Cursor review evidence.");
    if (repositories.some(repository => overlaps(repository, protectedPath))) {
      throw setupError("Cursor cannot isolate credential files in this checkout. No review was performed.");
    }
  }
  const denied = ["Shell(*)", "Write(**)", "Mcp(*:*)", "Read(**/.env*)", "Read(.env*)", "Read(**/.env*/**)"];
  for (const file of credFiles) denied.push(`Read(~/${file})`, `Read(${path.join(env.HOME, file)})`);
  for (const dir of credDirs) denied.push(`Read(~/${dir}/**)`, `Read(${path.join(env.HOME, dir)}/**)`);
  for (const location of [...locations, config]) denied.push(`Read(${location})`, `Read(${location}/**)`);
  return { allow: [], deny: [...new Set(denied)] };
}

export async function resolveCursorPolicy(root, repository, { sourceRepository = repository, fileAccess = "restricted", inputs = [], deadlineAt, signal }, env = process.env) {
  if (!["restricted", "host"].includes(fileAccess)) throw new Error("Unsupported Cursor file access.");
  const roots = [...new Set([sourceRepository, repository].map(file => realpathSync(file)))];
  const selected = env.CURSOR_CONFIG_DIR?.trim() ? env.CURSOR_CONFIG_DIR : null;
  const source = path.resolve(roots[0], selected ?? (env.XDG_CONFIG_HOME?.trim()
    ? path.join(env.XDG_CONFIG_HOME, "cursor") : path.join(env.HOME, ".cursor")));
  const defaults = { version: 1, editor: { vimMode: false } };
  if (fileAccess === "restricted") {
    const permissions = restrictedPermissions(env, roots, source, path.join(root, "home", ".cursor"), inputs);
    return { settings: { ...defaults, approvalMode: "allowlist", sandbox: { mode: "enabled", readBoundary: "workspace" }, permissions }, userSandbox: null };
  }

  const profile = optionalPolicy(path.join(source, "cli-config.json"));
  if (!profile && selected) throw setupError(`The selected Cursor profile has no cli-config.json in ${source}.`);
  const policy = profile ?? {};
  const userSandbox = hostUserSandbox(env.HOME);
  const approvalMode = policy.approvalMode ?? "allowlist";
  const { mode = "disabled", readBoundary, networkAccess, networkAllowlist } = policy.sandbox ?? {};
  if (!["enabled", "disabled"].includes(mode) || !["allowlist", "unrestricted", "auto-review"].includes(approvalMode)) {
    throw setupError("Invalid Cursor approval or sandbox mode.");
  }
  const sandbox = { mode };
  if (readBoundary !== undefined) {
    if (!["workspace", "system"].includes(readBoundary)) throw setupError("Invalid Cursor read boundary.");
    sandbox.readBoundary = readBoundary;
  } else if (!userSandbox) sandbox.readBoundary = "system";
  if (networkAccess !== undefined) {
    sandbox.networkAccess = networkAccess === "allowlist" ? "user_config_with_defaults" : networkAccess === "enabled" ? "allow_all" : networkAccess;
    if (!["user_config_only", "user_config_with_defaults", "allow_all"].includes(sandbox.networkAccess)) {
      throw setupError("Unsupported Cursor sandbox network policy.");
    }
  }
  if (networkAllowlist !== undefined) {
    if (!Array.isArray(networkAllowlist) || !networkAllowlist.every(rule => typeof rule === "string")) {
      throw setupError("Invalid Cursor sandbox network allowlist.");
    }
    sandbox.networkAllowlist = networkAllowlist;
  }
  const permissions = hostPermissions(policy.permissions, env.HOME, roots[0]);
  const fileSandbox = userSandbox?.type === "insecure_none" ? null : userSandbox;
  const readRoots = readBoundary === "workspace" || fileSandbox?.readBoundary === "workspace"
    ? [...roots, ...(fileSandbox?.additionalReadPaths ?? [])].map(canonicalPath) : null;
  const protectedFile = await hostEvidenceFilter(permissions, { roots, workspace: root, inputs, readRoots, deadlineAt, signal });
  return { settings: { ...defaults, approvalMode, sandbox, permissions }, userSandbox, protectedFile };
}

export function writeCursorPolicy(config, { settings, userSandbox }) {
  writeFileSync(path.join(config, "cli-config.json"), JSON.stringify(settings), { flag: "wx", mode: 0o600 });
  const sandboxFile = path.join(config, "sandbox.json");
  if (userSandbox) writeFileSync(sandboxFile, JSON.stringify(userSandbox), { flag: "wx", mode: 0o600 });
  return function verifyPolicy() {
    const actual = readProfile(path.join(config, "cli-config.json"));
    const expected = settings.sandbox;
    if (actual.approvalMode !== settings.approvalMode || actual.sandbox?.mode !== expected.mode
        || actual.sandbox.readBoundary !== expected.readBoundary
        || (actual.sandbox.networkAccess ?? "user_config_with_defaults") !== (expected.networkAccess ?? "user_config_with_defaults")
        || !isDeepStrictEqual(actual.sandbox.networkAllowlist ?? [], expected.networkAllowlist ?? [])
        || !isDeepStrictEqual(actual.permissions, settings.permissions)
        || !isDeepStrictEqual(optionalPolicy(sandboxFile), userSandbox)) throw new Error("Cursor changed the pinned review policy.");
  };
}
