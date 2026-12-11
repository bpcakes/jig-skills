#!/usr/bin/env node

// Start a review with the frozen private configuration. A Jig launch names
// its selected source home here because only Jig knows that account in time.

import { spawn } from "node:child_process";
import { realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { installAdapterCancellation, remainingAdapterTime } from "./adapter-runtime.mjs";
import { isWithin } from "./git-runtime.mjs";
import { runCommand } from "./review-context.mjs";
import { pinReviewFile, readPinnedFile } from "./review-input.mjs";
import toml from "./vendor/smol-toml-1.9.1.cjs";
import { CHANNEL_PERMISSION } from "./orchestration-channel.mjs";

const RENDER_TIMEOUT_MS = 60 * 1000;
const MAX_RENDER_BYTES = 64 * 1024 * 1024;
const PROJECT_DOC_OVERRIDES = Object.freeze(["-c", "project_doc_max_bytes=0"]);
const CONFIG_FILE = "config.toml";
const MAX_CONFIG_BYTES = 4 * 1024 * 1024;

export const MISSING_CREDENTIALS = "the Codex CLI reviewer requires file-based credentials in the selected home";
const PRIVATE_PROVIDER_KEY = "JIG_REVIEW_CODEX_PROVIDER_KEY";

// Keep transport settings under private names. A configured header might
// name PATH or a loader variable, neither of which it may set on the child.
function bindProviderEnvironment(provider, fromCheckout) {
  const bindings = {};
  const aliases = new Map();
  function bind(source, alias) {
    if (fromCheckout) throw isolationError("A configuration in the reviewed checkout cannot select provider credentials.");
    if (aliases.has(source)) return aliases.get(source);
    aliases.set(source, alias);
    bindings[alias] = source;
    return alias;
  }
  if (typeof provider.env_key === "string") provider.env_key = bind(provider.env_key, PRIVATE_PROVIDER_KEY);
  for (const [header, variable] of Object.entries(provider.env_http_headers ?? {})) {
    if (typeof variable === "string") {
      provider.env_http_headers[header] = bind(variable, `JIG_REVIEW_CODEX_PROVIDER_HEADER_KEY_${aliases.size}`);
    }
  }
  return { bindings, changed: aliases.size > 0 };
}

// Older Codex versions can select a default profile in config.toml. Apply
// that provider selection when present and strip project trust in each layer.
function privateConfig(text, { orchestrationChannel, bindEnvironment, fromCheckout } = {}) {
  let config;
  try { config = toml.parse(text, { integersAsBigInt: true }); }
  catch { throw isolationError("Invalid TOML in the selected Codex configuration."); }
  const removed = ["projects", "model_instructions_file", "experimental_instructions_file"];
  if (orchestrationChannel) removed.push("permissions", "default_permissions", "sandbox_mode", "sandbox_workspace_write");
  let changed = false;
  for (const layer of [config, ...Object.values(config.profiles ?? {})]) {
    for (const key of removed) {
      if (Object.hasOwn(layer, key)) {
        delete layer[key];
        changed = true;
      }
    }
  }
  const profile = typeof config.profile === "string" ? config.profiles?.[config.profile] : undefined;
  const providerId = profile?.model_provider ?? config.model_provider;
  const provider = typeof providerId === "string" && Object.hasOwn(config.model_providers ?? {}, providerId)
    ? config.model_providers[providerId] : undefined;
  const transport = bindEnvironment && provider ? bindProviderEnvironment(provider, fromCheckout) : { bindings: {}, changed: false };
  if (transport.changed) {
    const policy = config.shell_environment_policy ??= {};
    for (const layer of [policy, profile?.shell_environment_policy].filter(Boolean)) {
      layer.exclude = [...new Set([...(layer.exclude ?? policy.exclude ?? []), "JIG_REVIEW_CODEX_PROVIDER_*"])];
    }
  }
  return { text: changed || transport.changed ? toml.stringify(config, { numbersAsFloat: true }) : text, bindings: transport.bindings };
}

function reviewerConfig(text, options) {
  return privateConfig(text, options).text;
}

function prepareHome(sourceHome, privateHome, options = {}) {
  const source = path.join(sourceHome, CONFIG_FILE);
  // Only a home configuration outside the reviewed source may select an
  // additional inherited credential. Resolve links before granting access.
  let file;
  try { file = pinReviewFile(source); }
  catch (error) {
    if (error.code === "ENOENT") return {};
    throw isolationError("Cannot open the selected Codex configuration as a regular file.");
  }
  const fromCheckout = options.repositories?.some(root => {
    const repository = realpathSync(root);
    return [source, file.path].some(name => isWithin(name, repository));
  });
  const bytes = readPinnedFile(file, MAX_CONFIG_BYTES);
  if (bytes.length > MAX_CONFIG_BYTES) throw isolationError("Codex configuration exceeds 4 MiB.");
  const config = privateConfig(bytes.toString("utf8"), {
    ...options, fromCheckout,
  });
  writeFileSync(path.join(privateHome, CONFIG_FILE), config.text, { flag: "wx", mode: 0o600 });
  return config.bindings;
}

function prepareSessionHome(sourceHome, privateHome, options) {
  const bindings = prepareHome(sourceHome, privateHome, options);
  const auth = path.join(sourceHome, "auth.json");
  const fileLogin = statSync(auth, { throwIfNoEntry: false })?.isFile() === true;
  if (fileLogin) symlinkSync(auth, path.join(privateHome, "auth.json"));
  return { bindings, fileLogin };
}

export function sessionCredentials({ bindings, fileLogin }, environment) {
  const credentials = Object.fromEntries(Object.entries(bindings).filter(([, source]) => Object.hasOwn(environment, source))
    .map(([alias, source]) => [alias, environment[source]]));
  if (!fileLogin && !credentials[PRIVATE_PROVIDER_KEY]) {
    const message = `the selected Codex home has no auth.json; ${MISSING_CREDENTIALS}`;
    throw Object.assign(new Error(message), { providerError: message });
  }
  return credentials;
}

function isolationError(message) {
  return Object.assign(new Error(`Codex isolation incomplete: ${message}`), { providerError: `Codex isolation incomplete: ${message}` });
}

function renderedText(value, parts = []) {
  if (typeof value === "string") parts.push(value);
  else if (Array.isArray(value)) for (const item of value) renderedText(item, parts);
  else if (value && typeof value === "object") for (const item of Object.values(value)) renderedText(item, parts);
  return parts.join("\n");
}

function inspectionOptions({ cwd, privateHome, deadlineAt, signal, environment }) {
  return {
    cwd,
    timeoutMs: deadlineAt == null ? RENDER_TIMEOUT_MS : Math.min(RENDER_TIMEOUT_MS, remainingAdapterTime(deadlineAt)),
    maxBuffer: MAX_RENDER_BYTES,
    signal,
    env: { ...(environment ?? process.env), CODEX_HOME: privateHome },
  };
}

// Codex's own renderer is the authority on what it would load for this working
// directory, home, and configuration. Rendering needs no credentials or network.
async function renderPrompt(codexBin, context) {
  const result = await runCommand(codexBin, ["debug", "prompt-input", ...context.overrides, "isolation check"], inspectionOptions(context));
  try {
    return renderedText(JSON.parse(result.stdout.toString("utf8")));
  } catch {
    throw isolationError("codex debug prompt-input did not return a JSON prompt rendering.");
  }
}

// Codex lists the MCP servers its configuration defines, with their effective
// enabled state, without starting them.
async function mcpServers(codexBin, context) {
  const result = await runCommand(codexBin, [...context.overrides, "mcp", "list", "--json"], inspectionOptions(context));
  let servers;
  try {
    servers = JSON.parse(result.stdout.toString("utf8"));
  } catch {
    throw isolationError("codex mcp list did not return a JSON server list.");
  }
  if (!Array.isArray(servers) || servers.some((server) => typeof server?.name !== "string" || typeof server.enabled !== "boolean")) {
    throw isolationError("codex mcp list returned servers in an unrecognized format.");
  }
  return servers;
}

// Configuration overrides address a server by a dotted key, so only names that
// are bare TOML keys can be disabled; anything else fails isolation.
function mcpOverrides(names) {
  const unaddressable = names.filter((name) => !/^[A-Za-z0-9_-]+$/.test(name));
  if (unaddressable.length) throw isolationError(`MCP servers whose names cannot be disabled: ${unaddressable.join(", ")}`);
  return [...new Set(names)].sort().flatMap((name) => ["-c", `mcp_servers.${name}.enabled=false`]);
}

// Skills are listed as "(file: rN/relative/SKILL.md)" under a roots table of
// "- `rN` = `absolute root`" lines. Anything else is unrecognized: an entry
// that cannot be resolved cannot be disabled, so it must fail isolation rather
// than pass as "no ambient skills".
function listedSkills(text) {
  // General instructions also mention the skill headings and file syntax.
  // Only the bounded skills block describes what Codex actually loaded.
  const blocks = [...text.matchAll(/^<skills_instructions>\r?\n([\s\S]*?)^<\/skills_instructions>\r?$/gm)];
  if (blocks.length !== 1) return { files: [], unrecognized: ["expected one skills instructions section"] };
  const section = blocks[0][1];
  const heading = /^### Available skills\r?$/m.exec(section);
  if (!heading) return { files: [], unrecognized: ["no available skills list"] };
  const rootsSection = section.slice(0, heading.index);
  if (!/^### Skill roots\r?$/m.test(rootsSection)) return { files: [], unrecognized: ["no skill roots table"] };
  const list = section.slice(heading.index + heading[0].length);
  const roots = new Map();
  for (const match of rootsSection.matchAll(/^- `(r\d+)` = `(.+)`\r?$/gm)) roots.set(match[1], match[2]);
  const files = [];
  const unrecognized = [];
  for (const match of list.matchAll(/\(file: ([^)]+)\)/g)) {
    const reference = match[1];
    const rooted = /^(r\d+)\/(.+)$/.exec(reference);
    if (rooted && roots.has(rooted[1])) files.push(path.join(roots.get(rooted[1]), rooted[2]));
    else if (path.isAbsolute(reference)) files.push(path.normalize(reference));
    else unrecognized.push(reference);
  }
  // Every entry under the skill list must carry a file reference.
  for (const line of list.split("\n")) {
    if (line.startsWith("- ") && !/\(file: [^)]+\)/.test(line)) unrecognized.push(line.trim());
  }
  return { files, unrecognized };
}

// Everything Codex lists outside the private home is ambient: repository,
// user, or system skills. Codex's embedded skills live inside the private home.
function ambientSkills(text, privateHome) {
  let home = path.resolve(privateHome);
  try {
    home = realpathSync(privateHome);
  } catch {
    // The directory is created before rendering; fall back to the given path.
  }
  return [...new Set(listedSkills(text).files.filter((file) => {
    let real = file;
    try {
      real = realpathSync(file);
    } catch {
      // A listed but unreadable path is still ambient.
    }
    return !isWithin(file, home, { strict: true }) && !isWithin(real, home, { strict: true });
  }))].sort();
}

function instructionsLoaded(text) {
  return /^# AGENTS\.md instructions for /m.test(text);
}

// No project AGENTS.md files, and every listed ambient skill disabled by its
// SKILL.md path, which is how skills.config identifies a skill. The list always
// replaces the configured one, so a home's own skills.config cannot re-enable
// anything.
function isolationOverrides(skillFiles = []) {
  const files = [...new Set(skillFiles)].sort();
  return [...PROJECT_DOC_OVERRIDES, "-c", `skills.config=[${files.map((file) => `{path=${JSON.stringify(file)},enabled=false}`).join(",")}]`];
}

function assertRecognizedSkills(text) {
  const { unrecognized } = listedSkills(text);
  if (unrecognized.length) throw isolationError(`Codex listed skills in an unrecognized format and they cannot be disabled: ${unrecognized.join(", ")}`);
}

// Ask Codex what it would load with the session's own pinned overrides, disable
// all of it, then prove that only its own embedded skills, no AGENTS.md
// instructions, and no enabled MCP server remain. Fails closed, including when
// a rendering uses a format this adapter cannot interpret.
async function isolate(codexBin, context) {
  const pinned = context.overrides ?? [];
  const servers = mcpOverrides((await mcpServers(codexBin, { ...context, overrides: pinned })).map((server) => server.name));
  // An empty skills.config shows every discoverable skill, including any the
  // home's configuration disables, since the override list replaces it.
  const baseline = await renderPrompt(codexBin, { ...context, overrides: [...pinned, ...servers, ...isolationOverrides()] });
  assertRecognizedSkills(baseline);
  const overrides = [...servers, ...isolationOverrides(ambientSkills(baseline, context.privateHome))];
  const verification = await renderPrompt(codexBin, { ...context, overrides: [...pinned, ...overrides] });
  assertRecognizedSkills(verification);
  const leftover = ambientSkills(verification, context.privateHome);
  if (leftover.length) throw isolationError(`Codex still lists skills outside the private home: ${leftover.join(", ")}`);
  if (instructionsLoaded(verification)) throw isolationError("AGENTS.md instructions still load.");
  const enabled = (await mcpServers(codexBin, { ...context, overrides: [...pinned, ...overrides] })).filter((server) => server.enabled);
  if (enabled.length) throw isolationError(`MCP servers are still enabled: ${enabled.map((server) => server.name).join(", ")}`);
  return overrides;
}

// The session's pinned settings are the -c values the adapter put in the exec
// arguments; inspection uses the same ones so it sees what exec would load.
function pinnedOverrides(args) {
  return args.flatMap((arg, index) => (args[index - 1] === "-c" ? ["-c", arg] : []));
}

// Codex runs in this process group, so the adapter's group termination reaches
// it directly; forwarding covers a signal sent to this process alone. The exit
// status is passed on unchanged, so the adapter classifies Codex's own result.
function execCodex(codexBin, args) {
  const child = spawn(codexBin, args, { stdio: "inherit" });
  const forward = (signal) => child.kill(signal);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, forward);
  child.on("error", (error) => {
    process.stderr.write(`codex-review: could not start Codex: ${error.message}\n`);
    process.exit(127);
  });
  child.on("exit", (code, signal) => {
    for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.removeListener(name, forward);
    if (signal) process.kill(process.pid, signal);
    else process.exit(code ?? 1);
  });
}

async function main() {
  const argv = process.argv.slice(2);
  // The trusted setup subprocess returns variable names only. The supervisor
  // enforces its deadline and supplies the selected values to the provider.
  if (argv[0] === "--prepare-home") {
    const [, sourceHome, privateHome, options] = argv;
    const session = prepareSessionHome(sourceHome, privateHome, { ...JSON.parse(options), bindEnvironment: true });
    process.stdout.write(JSON.stringify(session));
    return;
  }
  const sourceHome = argv[0] === "--from-home" ? argv.splice(0, 2)[1] : null;
  const [codexBin, subcommand, ...rest] = argv;
  if (subcommand !== "exec") throw new Error("codex-session only starts review sessions.");
  const privateHome = process.env.CODEX_HOME;
  if (sourceHome) sessionCredentials(prepareSessionHome(sourceHome, privateHome, {
    orchestrationChannel: pinnedOverrides(rest).includes(CHANNEL_PERMISSION),
  }), {});
  const cancellation = installAdapterCancellation();
  let overrides;
  try {
    overrides = await isolate(codexBin, { cwd: process.cwd(), privateHome, overrides: pinnedOverrides(rest), signal: cancellation.signal });
  } catch (error) {
    if (!cancellation.parentSignal) throw error;
  } finally {
    cancellation.dispose();
  }
  // A signal received while inspecting ends this process the same way it would
  // have ended Codex.
  if (cancellation.parentSignal) process.kill(process.pid, cancellation.parentSignal);
  else execCodex(codexBin, ["exec", ...overrides, ...rest]);
}

const isMain = process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    // Nothing is written to stdout, which carries Codex's event stream; this
    // diagnostic is the startup failure the adapter classifies.
    process.stderr.write(`codex-review: ${error.message}\n`);
    process.exitCode = 1;
  });
}

export {
  PROJECT_DOC_OVERRIDES,
  ambientSkills,
  instructionsLoaded,
  isolate,
  isolationError,
  isolationOverrides,
  listedSkills,
  mcpOverrides,
  mcpServers,
  pinnedOverrides,
  prepareHome,
  renderPrompt,
  reviewerConfig,
};
