import { isDeepStrictEqual } from "node:util";
import { runCommand } from "./review-context.mjs";
import { remainingAdapterTime } from "./adapter-runtime.mjs";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { childEnvironment } from "./provider-launch.mjs";

function readProfile(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error("Invalid Cursor profile file.");
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally { closeSync(fd); }
}

async function keychainGrant(env, { deadlineAt, signal, lookup = runCommand }) {
  const deadline = Math.min(deadlineAt ?? Infinity, Date.now() + 5000);
  const services = [["cursor-access-token", "CURSOR_AUTH_TOKEN"], ["cursor-api-key", "CURSOR_API_KEY"]];
  for (const [service, variable] of services) {
    try {
      const result = await lookup("/usr/bin/security", ["find-generic-password", "-a", "cursor-user", "-s", service, "-w"], {
        timeoutMs: remainingAdapterTime(deadline), signal, killGraceMs: 0, stdioDrainMs: 0, maxBuffer: 32768,
        env: { HOME: env.HOME, PATH: "/usr/bin:/bin" },
      });
      const value = result.stdout.toString("utf8").trim();
      if (value) return { [variable]: value };
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (error.timedOut) throw Object.assign(new Error("Cursor authentication timed out reading Keychain before launch."),
        { timedOut: true });
      if (error.exitCode !== 44) throw new Error("Cursor authentication failed reading Keychain.");
    }
  }
}

function fileGrant(env, platform) {
  const config = platform === "darwin" ? path.join(env.HOME, ".cursor")
    : path.join(env.XDG_CONFIG_HOME || path.join(env.HOME, ".config"), "cursor");
  try {
    const data = readProfile(path.join(config, "auth.json"));
    if (data.signedOut) return;
    if (typeof data.accessToken === "string" && data.accessToken) return { CURSOR_AUTH_TOKEN: data.accessToken };
    if (typeof data.apiKey === "string" && data.apiKey) return { CURSOR_API_KEY: data.apiKey };
  } catch (error) {
    if (error.code !== "ENOENT") throw new Error("Cursor authentication failed reading its credential file.");
  }
}

export async function cursorAuthentication(env, useInstalledLogin, { platform = process.platform, ...runtime } = {}) {
  if (env.CURSOR_AUTH_TOKEN) return { CURSOR_AUTH_TOKEN: env.CURSOR_AUTH_TOKEN };
  if (env.CURSOR_API_KEY) return { CURSOR_API_KEY: env.CURSOR_API_KEY };
  const store = env.AGENT_CLI_CREDENTIAL_STORE;
  if (useInstalledLogin && store !== "memory") {
    const grant = platform === "darwin" && store !== "file" ? await keychainGrant(env, runtime) : fileGrant(env, platform);
    if (grant) return grant;
  }
  throw new Error("Cursor authentication required for private configuration. Supply an explicit Cursor credential or renew the Cursor sign-in.");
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
      throw new Error("Cursor requires a private evidence workspace outside repositories and ancestor Cursor configurations. Select a clean TMPDIR.");
    }
    if (dir === path.dirname(dir)) return;
  }
}

function hostPermissionError(message) {
  return Object.assign(new Error(message), { retryable: false });
}

// Cursor evaluates path tokens in the CLI's HOME and workspace. Materialize
// them while their original roots are still known. A wildcard-led token can
// also match an absolute path in the CLI matcher, so re-rooting it is ambiguous.
function hostPermissions(policy = {}, home, repository) {
  function relocate(rule) {
    const token = typeof rule === "string" && /^\s*(\w+)\s*\((.*)\)\s*$/.exec(rule);
    if (!token) throw hostPermissionError("Invalid Cursor host permission rule.");
    const [, tool, argument] = token;
    if (["Shell", "WebFetch", "Mcp"].includes(tool)) return rule;
    if (!["Read", "Write"].includes(tool)) throw hostPermissionError("Unsupported Cursor host permission rule.");
    const pattern = argument.trim();
    if (path.isAbsolute(pattern)) return rule;
    const fromHome = pattern === "~" || pattern.startsWith("~/");
    const root = fromHome ? home : repository;
    if (!pattern || /[\\\x00-\x1f]/.test(pattern) || /^[*?\[{!$]/.test(pattern)
        || (pattern.startsWith("~") && !fromHome) || pattern.split("/").includes("..")
        || !path.isAbsolute(root) || /[*?\[\]{}()\\\x00-\x1f]/.test(root)) {
      throw hostPermissionError("Cannot preserve a relative Cursor host file permission in the private workspace. Use an absolute path rule.");
    }
    return `${tool}(${path.join(root, fromHome ? pattern.slice(2) : pattern)})`;
  }
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) throw hostPermissionError("Invalid Cursor host permissions.");
  const { allow = [], deny = [] } = policy;
  if (!Array.isArray(allow) || !Array.isArray(deny)) throw hostPermissionError("Invalid Cursor host permission lists.");
  return { allow: allow.map(relocate), deny: [...new Set([...deny.map(relocate), "Mcp(*:*)"])] };
}

function restrictedPermissions(env, repo, source, config) {
  const credDirs = [".aws", ".ssh", ".config/gcloud", ".kube", ".cursor", ".claude", ".codex", ".config/cursor", ".config/Cursor", "Library/Application Support/Cursor"];
  const credFiles = [".netrc", ".claude.json"];
  const sensitivePaths = [...credDirs, ...credFiles].map(location => path.join(env.HOME, location)).concat([
    env.CLAUDE_CONFIG_DIR, env.CODEX_HOME, env.CURSOR_DATA_DIR, source,
    ...(env.XDG_CONFIG_HOME ? ["cursor", "Cursor", "gcloud"].map(dir => path.join(env.XDG_CONFIG_HOME, dir)) : [])]).filter(Boolean);
  for (const location of sensitivePaths) {
    const sensitive = exists(location) ? realpathSync(location) : path.resolve(location);
    if (sensitive === repo || repo.startsWith(sensitive + path.sep) || sensitive.startsWith(repo + path.sep)) {
      throw new Error("Cursor cannot isolate credential files in this checkout. No review was performed.");
    }
  }
  const denied = ["Shell(*)", "Write(**)", "Mcp(*:*)", "Read(**/.env*)", "Read(.env*)", "Read(**/.env*/**)"];
  for (const file of credFiles) denied.push(`Read(~/${file})`, `Read(${path.join(env.HOME, file)})`);
  for (const dir of credDirs) denied.push(`Read(~/${dir}/**)`, `Read(${path.join(env.HOME, dir)}/**)`);
  for (const dir of [...sensitivePaths, config]) {
    denied.push(`Read(${path.resolve(dir)}/**)`);
  }
  return { allow: [], deny: [...new Set(denied)] };
}

export async function prepareCursorSession(root, workspace, repository, fileAccess = "restricted", env = process.env, useInstalledLogin = false, runtime = {}) {
  assertIndependentWorkspace(workspace, repository);
  if (!["restricted", "host"].includes(fileAccess)) throw new Error("Unsupported Cursor file access.");
  const home = path.join(root, "home"), config = path.join(home, ".cursor"), tmp = path.join(root, "tmp");
  mkdirSync(config, { recursive: true, mode: 0o700 });
  mkdirSync(tmp, { mode: 0o700 });
  const host = fileAccess === "host";
  // Even the opt-out borrows only policy. Never register an external MCP
  // configuration, plugin, workspace approval store or hook directory.
  const source = env.CURSOR_CONFIG_DIR?.trim() ? env.CURSOR_CONFIG_DIR
    : env.XDG_CONFIG_HOME?.trim() ? path.join(env.XDG_CONFIG_HOME, "cursor") : path.join(env.HOME, ".cursor");
  let policy = {};
  if (host) policy = readProfile(path.join(source, "cli-config.json"));
  const mode = host ? policy.approvalMode ?? "allowlist" : "allowlist";
  const sandbox = host ? policy.sandbox?.mode ?? "disabled" : "enabled";
  if (!["enabled", "disabled"].includes(sandbox) || !["allowlist", "unrestricted", "auto-review"].includes(mode)) throw new Error("Invalid Cursor approval or sandbox mode.");
  const repo = realpathSync(repository);
  const permissions = host ? hostPermissions(policy.permissions, env.HOME, repo) : restrictedPermissions(env, repo, source, config);
  const readBoundary = host ? policy.sandbox?.readBoundary ?? "system" : "workspace";
  if (!["workspace", "system"].includes(readBoundary)) throw new Error("Invalid Cursor read boundary.");
  const sandboxPolicy = { mode: sandbox, readBoundary };
  if (host && policy.sandbox?.networkAccess !== undefined) {
    const configured = policy.sandbox.networkAccess;
    const networkAccess = configured === "allowlist" ? "user_config_with_defaults" : configured === "enabled" ? "allow_all" : configured;
    if (!["user_config_only", "user_config_with_defaults", "allow_all"].includes(networkAccess)) {
      throw new Error("Unsupported Cursor sandbox network policy.");
    }
    sandboxPolicy.networkAccess = networkAccess;
  }
  if (host && policy.sandbox?.networkAllowlist !== undefined) {
    if (!Array.isArray(policy.sandbox.networkAllowlist) || !policy.sandbox.networkAllowlist.every(rule => typeof rule === "string")) {
      throw new Error("Invalid Cursor sandbox network allowlist.");
    }
    sandboxPolicy.networkAllowlist = policy.sandbox.networkAllowlist;
  }
  const settings = { version: 1, editor: { vimMode: false }, approvalMode: mode, sandbox: sandboxPolicy, permissions };
  writeFileSync(path.join(config, "cli-config.json"), JSON.stringify(settings), { flag: "wx", mode: 0o600 });
  writeFileSync(path.join(config, "mcp.json"), '{"mcpServers":{}}\n', { flag: "wx", mode: 0o600 });
  const environment = childEnvironment(env, {
    PATH: [path.dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(path.delimiter), HOME: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp,
    CURSOR_DATA_DIR: config, CURSOR_CONFIG_DIR: config, AGENT_CLI_CREDENTIAL_STORE: "memory",
    ...await cursorAuthentication(env, useInstalledLogin, runtime) });
  function verifyPolicy() {
    const actual = readProfile(path.join(config, "cli-config.json"));
    if (actual.approvalMode !== mode || Object.entries(sandboxPolicy).some(([key, value]) => !isDeepStrictEqual(actual.sandbox?.[key], value))
        || !isDeepStrictEqual(actual.permissions, permissions)) throw new Error("Cursor changed the pinned review policy.");
  }
  return { environment, verifyPolicy, approvalMode: mode, sandboxMode: sandbox, confinement: host ? "unconfined" : "restricted" };
}
