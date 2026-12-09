// Shared launch resolution for external reviewer CLIs. A Jig launcher selects the
// provider home (account) immediately before the CLI starts; without one the
// adapters spawn the provider executable directly. The same resolution serves
// capability preflight, so the controller checks the executable that will run.
import { spawnSync } from "node:child_process";

import { accessSync, constants, lstatSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { userInfo } from "node:os";

const unavailablePath = new Set(["ENOENT", "ENOTDIR", "EACCES", "ELOOP", "ENAMETOOLONG"]);

// Resolve against the assignment's cwd and PATH before an adapter detaches.
export function findExecutable(executable, cwd, environment = process.env) {
  const dirs = executable.includes("/") ? [""] : (environment.PATH ?? "/usr/bin:/bin").split(path.delimiter);
  for (const dir of dirs) {
    const file = path.resolve(cwd, dir, executable);
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch (error) {
      if (!unavailablePath.has(error.code)) throw error;
    }
  }
  return null;
}

// A pinned release needs its sibling runtime even when another version is
// active. Identify the installation relative to the OS account, never $HOME.
export function cursorReleaseDirectory(executable, account) {
  try {
    const home = realpathSync((account ?? userInfo()).homedir);
    const release = path.dirname(executable);
    if (path.basename(executable) === "cursor-agent"
        && path.dirname(release) === path.join(home, ".local/share/cursor-agent/versions")
        && realpathSync(executable) === executable
        && ["cursor-agent", "node", "index.js"].every(name => lstatSync(path.join(release, name)).isFile())) return release;
  } catch { /* Standalone executables need no release directory. */ }
  return null;
}

// A host wrapper may delegate through the operator's PATH. Canonicalize it
// before changing cwd and keep checkout and shared writable bins out.
function hostWrapperDirectories(directories, inCheckout) {
  const uid = process.getuid();
  return directories.flatMap(dir => {
    try {
      const real = realpathSync(dir);
      const stat = statSync(real);
      return !inCheckout(real) && stat.isDirectory() && (stat.uid === 0 || stat.uid === uid)
        && !(stat.mode & 0o022) ? [real] : [];
    } catch (error) {
      if (!unavailablePath.has(error.code)) throw error;
      return [];
    }
  });
}

export function resolveCursorExecutable(repository, env = process.env, {
  override = env.JIG_CURSOR_BIN, sourceRepository = repository, fileAccess = "restricted",
} = {}) {
  const searchPath = (env.PATH ?? "").split(path.delimiter).filter(path.isAbsolute);
  if (override == null && !searchPath.length) return null;
  const selected = override != null ? findExecutable(override, sourceRepository, env)
    : findExecutable("cursor-agent", repository, { PATH: searchPath.join(path.delimiter) });
  if (!selected) return null;
  const executable = realpathSync(selected);
  const roots = [sourceRepository, repository].map(file => realpathSync(file));
  const inCheckout = file => roots.some(repo => file === repo || file.startsWith(repo + path.sep));
  if (override == null && (inCheckout(executable) || inCheckout(realpathSync(path.dirname(selected))))) return null;
  const distribution = cursorReleaseDirectory(executable);
  const directories = fileAccess === "host" && override != null ? hostWrapperDirectories(searchPath, inCheckout) : [];
  const runtimePath = [...new Set([...directories, ...(distribution ? [] : [path.dirname(process.execPath)]),
    "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].join(path.delimiter);
  // Host-mode overrides keep their invocation name (including multicall shims).
  return { executable: override == null ? executable : selected, distribution, runtimePath, installedLoginCandidate: override == null && distribution !== null };
}

const LAUNCHER_KINDS = new Set(["none", "auto"]);
const LAUNCHER_COMMANDS = Object.freeze({ claude: "claude", codex: "codex" });
const DEFAULT_LAUNCHER_BIN = "jig";

// Session markers that a Claude Code or Codex parent sets for its own child
// processes. A reviewer is an independent CLI session: inheriting these would
// attach it to the parent's messaging socket, session identity, effort, or
// sandbox state. The allowlist below keeps these markers out of every
// provider process and admits only the selected provider’s configuration.
const PARENT_SESSION_VARIABLES = Object.freeze([
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_CHILD_NOTES_DIR",
  "CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_PID",
  "CLAUDE_EFFORT",
  "CODEX_SANDBOX",
  "CODEX_SANDBOX_NETWORK_DISABLED",
]);

function normalizeLauncher(value, flag = "--launcher") {
  if (value == null) return "none";
  const launcher = String(value).trim();
  if (!launcher) throw new Error(`${flag} must not be blank.`);
  if (LAUNCHER_KINDS.has(launcher)) return launcher;
  if (launcher.startsWith("home:")) {
    const home = launcher.slice("home:".length);
    if (!home.trim()) throw new Error(`${flag} home:<name> requires a Jig home name or path.`);
    if (/[\0\r\n]/.test(home)) throw new Error(`${flag} home must be a single name or path.`);
    if (home.startsWith("-")) throw new Error(`${flag} home must not begin with -.`);
    return `home:${home}`;
  }
  throw new Error(`Unsupported ${flag} value "${launcher}". Use none, auto, or home:<name>.`);
}

function assertLauncherProvider(provider) {
  if (!Object.hasOwn(LAUNCHER_COMMANDS, provider)) {
    throw new Error(`Jig launchers support Claude and Codex, not ${provider}.`);
  }
}

function launcherBinary(inherited = process.env, override = null) {
  const binary = override ?? inherited.JIG_LAUNCHER_BIN ?? DEFAULT_LAUNCHER_BIN;
  if (typeof binary !== "string" || !binary.trim()) throw new Error("JIG_LAUNCHER_BIN must not be blank.");
  return binary;
}

// Help is local and does not inspect accounts or start a provider. Check each
// provider separately: older Jig releases can support only one launch command.
function supportsAutoLauncher(provider, { inherited = process.env, cwd = process.cwd(), timeoutMs = 1000 } = {}) {
  assertLauncherProvider(provider);
  try {
    const result = spawnSync(launcherBinary(inherited), [provider, "launch", "--help"], {
      cwd, env: childEnvironment(inherited, {}, provider), encoding: "utf8", timeout: timeoutMs,
      killSignal: "SIGKILL", maxBuffer: 64 * 1024, stdio: ["ignore", "pipe", "pipe"],
    });
    const help = result.stdout ?? "";
    return !result.error && result.status === 0
      && new RegExp(`Usage:\\s+\\S+\\s+${provider}\\s+launch\\b`, "i").test(help)
      && /^\s*--auto(?:\s|$)/m.test(help);
  } catch { return false; }
}

// The executable that a launch will actually start, for preflight checks.
function launchExecutable(provider, launcher, executable, inherited = process.env, override = null) {
  if (normalizeLauncher(launcher) === "none") return executable;
  assertLauncherProvider(provider);
  return launcherBinary(inherited, override);
}

// Every executable a bundled launch needs: the launcher when one is selected,
// plus the provider itself for Codex, whose adapter renders the prompt with the
// provider executable directly before Jig starts the review.
function preflightExecutables(provider, launcher, executable, inherited = process.env, override = null) {
  if (normalizeLauncher(launcher) === "none") return [executable];
  assertLauncherProvider(provider);
  const launcherBin = launcherBinary(inherited, override);
  return provider === "codex" ? [launcherBin, executable] : [launcherBin];
}

function resolveProviderLaunch({ provider, launcher, executable, args, inherited = process.env, jigBin = null }) {
  const normalized = normalizeLauncher(launcher);
  if (normalized === "none") return { command: executable, args: [...args], launcher: normalized };
  assertLauncherProvider(provider);
  const selection = normalized === "auto" ? ["--auto"] : [normalized.slice("home:".length)];
  return {
    command: launcherBinary(inherited, jigBin),
    args: [LAUNCHER_COMMANDS[provider], "launch", ...selection, "--", ...args],
    launcher: normalized,
  };
}

// Unknown parent variables, including cloud credentials and loader settings,
// stay out of the provider process. Only its own authentication is passed.
export const PROXY_VARIABLES = Object.freeze(["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"]);
// The Cursor adapter inspects these locations before staging evidence. The
// provider itself receives none of them.
export const credentialFileVariables = ["GOOGLE_APPLICATION_CREDENTIALS", "AWS_SHARED_CREDENTIALS_FILE", "KUBECONFIG"];
export function credentialFilePaths(name, value) {
  if (!value) return [];
  return name === "KUBECONFIG" ? value.split(path.delimiter).filter(Boolean) : [value];
}
// USER and LOGNAME identify the OS account to native credential stores.
const runtimeVariables = [...PROXY_VARIABLES, "PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "TMP", "TEMP"];
export const providerVariables = {
  claude: ["CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "NODE_EXTRA_CA_CERTS"],
  codex: ["CODEX_HOME", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_CA_CERTIFICATE", "SSL_CERT_FILE"],
  cursor: ["CURSOR_API_KEY", "CURSOR_AUTH_TOKEN"],
  antigravity: ["GEMINI_API_KEY", "GOOGLE_GEMINI_BASE_URL", "AGY_ADC_AUTH", "AGY_ACCOUNT", "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_QUOTA_PROJECT", "GOOGLE_CLOUD_LOCATION"],
};

function childEnvironment(inherited = process.env, overrides = {}, provider) {
  const names = [...runtimeVariables, ...(providerVariables[provider] ?? [])];
  const environment = Object.fromEntries(names.filter(name => inherited[name] !== undefined)
    .map(name => [name, inherited[name]]));
  for (const [name, value] of Object.entries(overrides)) {
    if (value == null) delete environment[name];
    else environment[name] = value;
  }
  return environment;
}

export {
  PARENT_SESSION_VARIABLES,
  childEnvironment,
  launchExecutable,
  launcherBinary,
  normalizeLauncher,
  preflightExecutables,
  resolveProviderLaunch,
  supportsAutoLauncher,
};
