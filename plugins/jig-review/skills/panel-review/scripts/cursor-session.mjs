import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { remainingAdapterTime } from "./adapter-runtime.mjs";
import { canBorrowCursorLogin } from "./cursor-installation.mjs";
import { readProfile, writeCursorPolicy } from "./cursor-policy.mjs";
import { childEnvironment } from "./provider-launch.mjs";
import { runCommand } from "./review-context.mjs";

export { assertIndependentWorkspace, resolveCursorPolicy } from "./cursor-policy.mjs";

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

export async function prepareCursorSession(root, policy, cursor, runtime, env = process.env) {
  const home = path.join(root, "home"), config = path.join(home, ".cursor"), tmp = path.join(root, "tmp");
  mkdirSync(config, { recursive: true, mode: 0o700 });
  mkdirSync(tmp, { mode: 0o700 });
  const verifyPolicy = writeCursorPolicy(config, policy);
  writeFileSync(path.join(config, "mcp.json"), '{"mcpServers":{}}\n', { flag: "wx", mode: 0o600 });
  const useInstalledLogin = cursor.installedLoginCandidate && !env.CURSOR_AUTH_TOKEN && !env.CURSOR_API_KEY
    && env.AGENT_CLI_CREDENTIAL_STORE !== "memory" && await canBorrowCursorLogin(cursor.executable, runtime);
  const environment = childEnvironment(env, {
    PATH: [...(cursor.distribution ? [] : [path.dirname(process.execPath)]), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(path.delimiter), HOME: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp,
    CURSOR_DATA_DIR: config, CURSOR_CONFIG_DIR: config, AGENT_CLI_CREDENTIAL_STORE: "memory",
    ...await cursorAuthentication(env, useInstalledLogin, runtime) });
  return { environment, verifyPolicy };
}
