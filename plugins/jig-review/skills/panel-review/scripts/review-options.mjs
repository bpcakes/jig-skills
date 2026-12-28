#!/usr/bin/env node

import os from "node:os";
import path from "node:path";
import { normalizeLauncher, supportsAutoLauncher } from "./provider-launch.mjs";
import { normalizeExcludePaths } from "./review-exclusions.mjs";
import { isMainModule } from "./signal-cancellation.mjs";

const REVIEWER_ORDER = ["claude", "codex", "cursor", "antigravity"];
const REVIEWER_LABELS = Object.freeze(["Claude", "Codex", "Cursor", "Antigravity"]);
const REVIEWERS = new Set(REVIEWER_ORDER);
const CLAUDE_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const CLAUDE_FILE_ACCESS = new Set(["restricted", "host"]);
const CODEX_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max", "ultra"]);
// Values of the Codex CLI model_reasoning_effort key; the CLI adapter rejects max and ultra.
const CODEX_CLI_EFFORTS = new Set(["minimal", "low", "medium", "high", "xhigh"]);
const CODEX_RUNTIMES = new Set(["native", "cli"]);
// The agent running the skill. Only Codex hosts a native Codex reviewer subagent.
const HOSTS = new Set(["codex", "claude", "antigravity"]);
const HOST_LABELS = Object.freeze({ codex: "Codex", claude: "Claude Code", antigravity: "Antigravity" });
const CURSOR_MODELS = Object.freeze({
  low: "cursor-grok-4.6-low",
  medium: "cursor-grok-4.6-medium",
  high: "cursor-grok-4.6-high",
  xhigh: "cursor-grok-4.6-xhigh",
});
const CURSOR_SPEEDS = new Set(["standard", "fast"]);
// Antigravity model IDs carry their effort level. The reviewer has no shell by
// default; "sandbox" adds terminal commands confined by the Antigravity sandbox.
const ANTIGRAVITY_DEFAULT_MODEL = "gemini-4-neon-high";
const ANTIGRAVITY_SHELLS = new Set(["none", "sandbox"]);
const REVIEW_VALUE_FLAGS = new Map([
  ["--host", "host"],
  ["--reviewers", "reviewers"],
  ["--claude-model", "claudeModel"],
  ["--claude-effort", "claudeEffort"],
  ["--claude-file-access", "claudeFileAccess"],
  ["--claude-config-dir", "claudeConfigDir"],
  ["--claude-launcher", "claudeLauncher"],
  ["--codex-model", "codexModel"],
  ["--codex-effort", "codexEffort"],
  ["--codex-runtime", "codexRuntime"],
  ["--codex-launcher", "codexLauncher"],
  ["--cursor-model", "cursorModel"],
  ["--cursor-effort", "cursorEffort"],
  ["--cursor-speed", "cursorSpeed"],
  ["--antigravity-model", "antigravityModel"],
  ["--antigravity-shell", "antigravityShell"],
  ["--exclude-path", "excludePaths"],
]);

function reviewOptionTakesValue(flag) {
  if (flag === "--all-reviewers" || flag === "--log-to-beads") return false;
  if (REVIEW_VALUE_FLAGS.has(flag)) return true;
  throw new Error(`Unsupported argument: ${flag}`);
}

function readOptionValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value == null || value === "" || value.startsWith("--")) {
    throw new Error(`Missing value for ${flag}`);
  }
  return value;
}

function cursorModel(effortLevel, speed = "standard") {
  const model = CURSOR_MODELS[effortLevel];
  return speed === "fast" ? `${model}-fast` : model;
}

function nonblank(flag, value) {
  const normalized = String(value).trim();
  if (!normalized) throw new Error(`${flag} must not be blank.`);
  return normalized;
}

function effort(flag, value, supported) {
  const normalized = nonblank(flag, value).toLowerCase();
  if (!supported.has(normalized)) {
    throw new Error(`Unsupported ${flag} value "${normalized}". Use ${[...supported].join(", ")}.`);
  }
  return normalized;
}

function modelId(flag, value) {
  const id = nonblank(flag, value);
  if (id.startsWith("-")) throw new Error(`${flag} requires a model ID, got "${id}".`);
  return id;
}

function normalizeClaudeConfigDir(value, flag = "--claude-config-dir") {
  if (value == null) return null;
  let configDir = String(value).trim();
  if (!configDir) throw new Error(`${flag} must not be blank.`);
  if (/[\0\r\n]/.test(configDir)) throw new Error(`${flag} must be a single filesystem path.`);
  if (configDir === "~") configDir = os.homedir();
  else if (configDir.startsWith("~/")) configDir = path.join(os.homedir(), configDir.slice(2));
  else if (configDir.startsWith("~")) throw new Error(`${flag} supports only ~ or ~/ home-directory expansion.`);
  if (!path.isAbsolute(configDir)) throw new Error(`${flag} must be an absolute path or start with ~/.`);
  return path.normalize(configDir);
}

function resolveClaudeOptions({
  model = "opus",
  effort: effortLevel = null,
  fileAccess = "restricted",
  configDir = null,
  launcher = null,
} = {}, prefix = "--claude-", { allowEmptyEffort = false } = {}) {
  const adapter = prefix === "--";
  const checkModel = () => {
    if (model === null) throw new Error(`${prefix}model must not be blank.`);
    return nonblank(`${prefix}model`, model);
  };
  const checkAccess = () => {
    if (!adapter) return effort(`${prefix}file-access`, fileAccess, CLAUDE_FILE_ACCESS);
    const normalized = String(fileAccess).trim().toLowerCase();
    if (!CLAUDE_FILE_ACCESS.has(normalized)) {
      throw new Error(`Unsupported file access "${normalized}". Use restricted or host.`);
    }
    return normalized;
  };
  const checkEffort = () => {
    if (effortLevel == null || (allowEmptyEffort && effortLevel === "")) return null;
    if (!adapter) return effort(`${prefix}effort`, effortLevel, CLAUDE_EFFORTS);
    const normalized = String(effortLevel).trim().toLowerCase();
    if (!CLAUDE_EFFORTS.has(normalized)) {
      throw new Error(`Unsupported effort "${normalized}". Use low, medium, high, xhigh, or max.`);
    }
    return normalized;
  };
  const checkHome = () => {
    const resolvedConfigDir = normalizeClaudeConfigDir(configDir, `${prefix}config-dir`);
    const resolvedLauncher = normalizeLauncher(launcher, `${prefix}launcher`);
    if (resolvedLauncher !== "none" && resolvedConfigDir != null) {
      throw new Error(adapter
        ? "--config-dir cannot be combined with --launcher; select the Claude home through the launcher."
        : `${prefix}config-dir cannot be combined with ${prefix}launcher; the launcher selects the Claude home.`);
    }
    return { configDir: resolvedConfigDir, launcher: resolvedLauncher };
  };
  if (adapter) {
    const normalizedAccess = checkAccess();
    const home = checkHome();
    return { model: checkModel(), effort: checkEffort(), fileAccess: normalizedAccess, ...home };
  }
  const resolvedModel = checkModel();
  const normalizedEffort = checkEffort();
  const normalizedAccess = checkAccess();
  return { model: resolvedModel, effort: normalizedEffort, fileAccess: normalizedAccess, ...checkHome() };
}

function resolveCodexCliOptions({ model = null, effort: effortLevel = null, launcher = null } = {}) {
  const resolvedModel = model == null ? null : nonblank("--model", model);
  const resolvedEffort = effortLevel == null ? null : String(effortLevel).trim().toLowerCase();
  if (resolvedEffort != null && !CODEX_CLI_EFFORTS.has(resolvedEffort)) {
    throw new Error(`Unsupported effort "${resolvedEffort}". The Codex CLI accepts ${[...CODEX_CLI_EFFORTS].join(", ")}.`);
  }
  return {
    model: resolvedModel,
    effort: resolvedEffort,
    launcher: normalizeLauncher(launcher, "--launcher"),
  };
}

function resolveCursorOptions({ model, effort: effortLevel, speed }, prefix) {
  if (model != null) {
    if (effortLevel != null || speed != null) {
      throw new Error(`${prefix}model cannot be combined with ${prefix}effort or ${prefix}speed.`);
    }
    return { effort: null, speed: null, model: modelId(`${prefix}model`, model) };
  }
  const cursorEffort = effort(`${prefix}effort`, effortLevel ?? "high", new Set(Object.keys(CURSOR_MODELS)));
  const cursorSpeed = effort(`${prefix}speed`, speed ?? "standard", CURSOR_SPEEDS);
  return { effort: cursorEffort, speed: cursorSpeed, model: cursorModel(cursorEffort, cursorSpeed) };
}

function resolveAntigravityOptions({ model, shell }, prefix) {
  return {
    model: modelId(`${prefix}model`, model ?? ANTIGRAVITY_DEFAULT_MODEL),
    shell: effort(`${prefix}shell`, shell ?? "none", ANTIGRAVITY_SHELLS),
  };
}

function parseReviewers(value) {
  const values = String(value).split(",").map((item) => item.trim().toLowerCase());
  if (!values.length || values.some((item) => !item)) {
    throw new Error("--reviewers requires a comma-separated list.");
  }
  const selected = new Set();
  for (const reviewer of values) {
    if (!REVIEWERS.has(reviewer)) {
      throw new Error(`Unknown reviewer "${reviewer}". Use claude, codex, cursor, or antigravity.`);
    }
    if (selected.has(reviewer)) throw new Error(`Duplicate reviewer "${reviewer}".`);
    selected.add(reviewer);
  }
  return REVIEWER_ORDER.filter((reviewer) => selected.has(reviewer));
}

// Native Codex is the host's own subagent. The CLI runtime runs the codex-review
// adapter as an independent process, which is the only form a Jig launcher can
// start, so selecting a launcher selects the CLI runtime. Only a Codex host has
// a Codex subagent; other hosts default to and require the CLI runtime.
function codexEfforts(runtime) {
  return runtime === "cli" ? CODEX_CLI_EFFORTS : CODEX_EFFORTS;
}

function assertHostRuntime(host, runtime) {
  if (host !== "codex" && runtime === "native") {
    throw new Error(`${HOST_LABELS[host] ?? host} has no native Codex subagent; Codex reviews there use the cli runtime.`);
  }
}

// With deferCodexEffort, a reviewer configuration file may still change the
// runtime, so the effort is only checked against the union here and validated
// against the effective runtime once that is resolved.
function codexOptions(raw, provided, host, { deferCodexEffort = false } = {}) {
  let runtime = effort("--codex-runtime", raw.codexRuntime ?? (host === "codex" ? "native" : "cli"), CODEX_RUNTIMES);
  assertHostRuntime(host, runtime);
  const launcher = normalizeLauncher(raw.codexLauncher, "--codex-launcher");
  if (launcher !== "none") {
    if (provided.has("--codex-runtime") && runtime === "native") {
      throw new Error("--codex-launcher runs Codex through its CLI adapter; use --codex-runtime cli or omit --codex-runtime.");
    }
    runtime = "cli";
  }
  return {
    model: raw.codexModel == null ? null : nonblank("--codex-model", raw.codexModel),
    effort: raw.codexEffort == null
      ? null
      : effort("--codex-effort", raw.codexEffort,
        deferCodexEffort ? new Set([...CODEX_EFFORTS, ...CODEX_CLI_EFFORTS]) : codexEfforts(runtime)),
    runtime,
    launcher,
  };
}

function defaultLauncherCandidates(review, argv) {
  return ["claude", "codex"].filter(provider => review[provider]
    && !argv.includes(`--${provider}-launcher`)
    && (provider !== "claude" || review.claude.configDir == null)
    && (provider !== "codex" || !(argv.includes("--codex-runtime") && review.codex.runtime === "native")));
}

// Resolve only omitted choices, after controller config has selected the runtime
// and custom adapters. Persist this concrete result; resume never probes again.
function withDefaultLaunchers(review, candidates, reviewers = [], available = supportsAutoLauncher) {
  const resolved = structuredClone(review);
  for (const provider of candidates) {
    const settings = resolved[provider];
    const configured = reviewers.find(entry => entry.id === provider);
    if (!settings || settings.launcher !== "none" || configured?.command) continue;
    if (provider === "claude" && settings.configDir != null) continue;
    if (provider === "codex") {
      const runtime = configured?.runtime ?? settings.runtime;
      if (configured?.runtime === "native") continue;
      // An explicitly requested native-only effort must not be silently changed.
      if (runtime === "native" && settings.effort != null && !CODEX_CLI_EFFORTS.has(settings.effort)) continue;
    }
    if (available(provider)) {
      settings.launcher = "auto";
      if (provider === "codex") settings.runtime = "cli";
    }
  }
  return resolved;
}

function parseArgs(argv, parseOptions = {}) {
  const raw = {
    host: "codex",
    reviewers: "claude,codex",
    claudeModel: "opus",
    claudeEffort: null,
    claudeFileAccess: "restricted",
    claudeConfigDir: null,
    claudeLauncher: null,
    codexModel: null,
    codexEffort: null,
    codexRuntime: null,
    codexLauncher: null,
    cursorModel: null,
    cursorEffort: null,
    cursorSpeed: null,
    antigravityModel: null,
    antigravityShell: null,
    excludePaths: [],
  };
  const provided = new Set();

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (!reviewOptionTakesValue(flag)) {
      if (provided.has(flag)) throw new Error(`Duplicate argument: ${flag}`);
      provided.add(flag);
      continue;
    }
    const property = REVIEW_VALUE_FLAGS.get(flag);
    if (provided.has(flag) && flag !== "--exclude-path") {
      throw new Error(`Duplicate argument: ${flag}`);
    }
    const value = readOptionValue(argv, index, flag);
    if (flag === "--exclude-path") raw.excludePaths.push(value);
    else raw[property] = value;
    provided.add(flag);
    index += 1;
  }

  if (provided.has("--all-reviewers") && provided.has("--reviewers")) {
    throw new Error("--all-reviewers cannot be combined with --reviewers.");
  }
  const host = effort("--host", raw.host, HOSTS);
  const reviewers = provided.has("--all-reviewers")
    ? [...REVIEWER_ORDER]
    : parseReviewers(raw.reviewers);
  const selected = new Set(reviewers);
  const reviewerFlags = {
    claude: [
      "--claude-model",
      "--claude-effort",
      "--claude-file-access",
      "--claude-config-dir",
      "--claude-launcher",
    ],
    codex: ["--codex-model", "--codex-effort", "--codex-runtime", "--codex-launcher"],
    cursor: ["--cursor-model", "--cursor-effort", "--cursor-speed"],
    antigravity: ["--antigravity-model", "--antigravity-shell"],
  };
  for (const [reviewer, configurationFlags] of Object.entries(reviewerFlags)) {
    if (selected.has(reviewer)) continue;
    const invalid = configurationFlags.find((flag) => provided.has(flag));
    if (invalid) throw new Error(`${invalid} requires selecting ${reviewer} in --reviewers.`);
  }

  const claude = selected.has("claude")
    ? resolveClaudeOptions({
        model: raw.claudeModel,
        effort: raw.claudeEffort,
        fileAccess: raw.claudeFileAccess,
        configDir: raw.claudeConfigDir,
        launcher: raw.claudeLauncher,
      }, "--claude-")
    : null;
  const codex = selected.has("codex") ? codexOptions(raw, provided, host, { deferCodexEffort: true }) : null;
  const cursor = selected.has("cursor")
    ? resolveCursorOptions({ model: raw.cursorModel, effort: raw.cursorEffort, speed: raw.cursorSpeed }, "--cursor-")
    : null;
  const antigravity = selected.has("antigravity")
    ? resolveAntigravityOptions({ model: raw.antigravityModel, shell: raw.antigravityShell }, "--antigravity-")
    : null;

  const review = {
    ...(provided.has("--log-to-beads") ? { logToBeads: true } : {}),
    host,
    reviewers,
    claude,
    codex,
    cursor,
    antigravity,
    excludePaths: normalizeExcludePaths(raw.excludePaths),
  };
  const resolved = parseOptions.deferLauncherDefaults ? review
    : withDefaultLaunchers(review, defaultLauncherCandidates(review, argv), [], parseOptions.launcherAvailable);
  if (resolved.codex?.effort != null && !parseOptions.deferCodexEffort) {
    effort("--codex-effort", resolved.codex.effort, codexEfforts(resolved.codex.runtime));
  }
  return resolved;
}

// CLAUDECODE and ANTIGRAVITY_AGENT (or ANTIGRAVITY_CONVERSATION_ID) mark a
// command started from a Claude Code or Antigravity session, where an omitted
// --host most likely means the parent forgot it and is about to use the Codex
// host's defaults. A Codex session started from such a shell inherits those
// markers too, so they can neither choose the host nor be an error: they earn
// a note beside the unchanged result.
function hostNote(argv, environment = process.env) {
  if (argv.includes("--host")) return null;
  const claude = Boolean(environment.CLAUDECODE);
  const antigravityMarker = environment.ANTIGRAVITY_AGENT
    ? "ANTIGRAVITY_AGENT"
    : environment.ANTIGRAVITY_CONVERSATION_ID
      ? "ANTIGRAVITY_CONVERSATION_ID"
      : null;
  if (claude && antigravityMarker) {
    return `note: CLAUDECODE and ${antigravityMarker} are set and --host was not given, so the Codex host is assumed. Pass --host claude or --host antigravity if that host is running this skill.`;
  }
  if (claude) {
    return "note: CLAUDECODE is set and --host was not given, so the Codex host is assumed. Pass --host claude if Claude Code is running this skill.";
  }
  if (antigravityMarker) {
    return `note: ${antigravityMarker} is set and --host was not given, so the Codex host is assumed. Pass --host antigravity if Antigravity is running this skill.`;
  }
  return null;
}

function main() {
  const argv = process.argv.slice(2);
  const result = parseArgs(argv);
  const note = hostNote(argv);
  if (note) process.stderr.write(`review-options: ${note}\n`);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (isMainModule(import.meta.url)) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`review-options: ${error.message}\n`);
    process.exitCode = 1;
  }
}

export {
  ANTIGRAVITY_DEFAULT_MODEL,
  ANTIGRAVITY_SHELLS,
  CODEX_CLI_EFFORTS,
  CODEX_EFFORTS,
  CURSOR_MODELS,
  CURSOR_SPEEDS,
  REVIEWER_LABELS,
  assertHostRuntime,
  codexEfforts,
  cursorModel,
  defaultLauncherCandidates,
  hostNote,
  parseArgs,
  readOptionValue,
  resolveAntigravityOptions,
  resolveClaudeOptions,
  resolveCodexCliOptions,
  resolveCursorOptions,
  reviewOptionTakesValue,
  withDefaultLaunchers,
};
