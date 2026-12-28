import "./fixtures/no-session-marker.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  ANTIGRAVITY_DEFAULT_MODEL,
  CURSOR_MODELS,
  hostNote,
  parseArgs as parseReviewArgs,
} from "../skills/panel-review/scripts/review-options.mjs";

// These baseline cases exercise hosts without Jig; launcher-defaults covers
// capability detection using isolated executables, independent of the test host.
const parseArgs = (argv, options = {}) => parseReviewArgs(argv, { launcherAvailable: () => false, ...options });

test("default reviewers remain Claude and Codex", () => {
  assert.deepEqual(parseArgs([]), {
    host: "codex",
    reviewers: ["claude", "codex"],
    claude: {
      model: "opus",
      effort: null,
      fileAccess: "restricted",
      configDir: null,
      launcher: "none",
    },
    codex: { model: null, effort: null, runtime: "native", launcher: "none" },
    cursor: null,
    antigravity: null,
    excludePaths: [],
  });
});

test("all-reviewers selects every provider in canonical order", () => {
  assert.deepEqual(
    parseArgs([
      "--all-reviewers",
      "--cursor-effort",
      "xhigh",
      "--cursor-speed",
      "fast",
    ]),
    {
      host: "codex",
      reviewers: ["claude", "codex", "cursor", "antigravity"],
      claude: {
        model: "opus",
        effort: null,
        fileAccess: "restricted",
        configDir: null,
        launcher: "none",
      },
      codex: { model: null, effort: null, runtime: "native", launcher: "none" },
      cursor: {
        effort: "xhigh",
        speed: "fast",
        model: "cursor-grok-4.6-xhigh-fast",
      },
      antigravity: { model: "gemini-4-neon-high", shell: "none" },
      excludePaths: [],
    },
  );
});

test("reviewers and namespaced model settings are normalized", () => {
  assert.deepEqual(
    parseArgs([
      "--reviewers",
      "cursor, Claude, codex",
      "--claude-model",
      "sonnet",
      "--claude-effort",
      "max",
      "--claude-file-access",
      "HOST",
      "--codex-model",
      "gpt-5.6-sol",
      "--codex-effort",
      "ultra",
      "--cursor-effort",
      "xhigh",
      "--cursor-speed",
      "fast",
    ]),
    {
      host: "codex",
      reviewers: ["claude", "codex", "cursor"],
      claude: {
        model: "sonnet",
        effort: "max",
        fileAccess: "host",
        configDir: null,
        launcher: "none",
      },
      codex: { model: "gpt-5.6-sol", effort: "ultra", runtime: "native", launcher: "none" },
      cursor: {
        effort: "xhigh",
        speed: "fast",
        model: "cursor-grok-4.6-xhigh-fast",
      },
      antigravity: null,
      excludePaths: [],
    },
  );
  assert.equal(CURSOR_MODELS.high, "cursor-grok-4.6-high");
});

test("single-reviewer selection does not configure or require other CLIs", () => {
  assert.deepEqual(parseArgs(["--reviewers", "cursor"]).cursor, {
    model: "cursor-grok-4.6-high", effort: "high", speed: "standard",
  });
  assert.deepEqual(parseArgs(["--reviewers", "cursor", "--cursor-effort", "low"]), {
    host: "codex",
    reviewers: ["cursor"],
    claude: null,
    codex: null,
    cursor: {
      effort: "low",
      speed: "standard",
      model: "cursor-grok-4.6-low",
    },
    antigravity: null,
    excludePaths: [],
  });
});

test("an explicit Cursor model selects the exact ID and excludes Grok preset flags", () => {
  const model = "Custom-Model[context=1m,effort=high]";
  const args = ["--reviewers", "cursor", "--cursor-model", model];
  assert.deepEqual(parseArgs(args).cursor, { model, effort: null, speed: null });
  assert.throws(() => parseArgs([...args, "--cursor-effort", "high"]), /cannot be combined/);
  assert.throws(() => parseArgs([...args, "--cursor-speed", "standard"]), /cannot be combined/);
  assert.throws(() => parseArgs(["--cursor-model", model]), /requires selecting cursor/);
  assert.throws(() => parseArgs(["--reviewers", "cursor", "--cursor-model", "  "]), /blank/);
});

test("Antigravity is opt-in, defaults to no shell, and passes a model ID through", () => {
  assert.equal(parseArgs([]).antigravity, null);
  assert.deepEqual(parseArgs(["--reviewers", "antigravity"]), {
    host: "codex",
    reviewers: ["antigravity"],
    claude: null,
    codex: null,
    cursor: null,
    antigravity: { model: ANTIGRAVITY_DEFAULT_MODEL, shell: "none" },
    excludePaths: [],
  });
  assert.deepEqual(parseArgs(["--reviewers", "antigravity,claude"]).reviewers, ["claude", "antigravity"]);
  const args = ["--reviewers", "antigravity", "--antigravity-model"];
  assert.deepEqual(
    parseArgs([...args, "claude-opus-5-5-high", "--antigravity-shell", "sandbox"]).antigravity,
    { model: "claude-opus-5-5-high", shell: "sandbox" },
  );
  assert.throws(() => parseArgs([...args, "  "]), /blank/);
  assert.throws(() => parseArgs(args), /Missing value/);
  assert.throws(() => parseArgs(["--reviewers", "antigravity", "--antigravity-shell", "host"]), /Unsupported --antigravity-shell/);
  assert.throws(() => parseArgs(["--antigravity-model", "gemini-4-neon-low"]), /requires selecting antigravity/);
  assert.throws(() => parseArgs(["--antigravity-shell", "sandbox"]), /requires selecting antigravity/);
  assert.throws(() => parseArgs(["--reviewers", "gemini"]), /Use claude, codex, cursor, or antigravity/);
});

test("review exclusions are repeatable, normalized, and deduplicated", () => {
  assert.deepEqual(parseArgs([
    "--exclude-path",
    "/.agent/",
    "--exclude-path",
    "build/output",
    "--exclude-path",
    ".agent",
  ]).excludePaths, [".agent", "build/output"]);
  assert.throws(
    () => parseArgs(["--exclude-path", "../outside"]),
    /normalized repository-relative path/,
  );
  assert.throws(
    () => parseArgs(["--exclude-path", "*.jsonl"]),
    /glob patterns/,
  );
  assert.throws(
    () => parseArgs(["--exclude-path", ".reviewignore"]),
    /cannot exclude itself/,
  );
});

test("reviewer-specific settings require selecting that reviewer", () => {
  assert.throws(
    () => parseArgs(["--reviewers", "codex", "--claude-model", "opus"]),
    /requires selecting claude/,
  );
  assert.throws(
    () => parseArgs(["--reviewers", "codex", "--claude-file-access", "host"]),
    /requires selecting claude/,
  );
  assert.throws(
    () => parseArgs(["--reviewers", "codex", "--claude-config-dir", "~/.claude-work"]),
    /requires selecting claude/,
  );
  assert.throws(
    () => parseArgs(["--reviewers", "claude", "--cursor-effort", "high"]),
    /requires selecting cursor/,
  );
  assert.throws(
    () => parseArgs(["--reviewers", "claude", "--cursor-speed", "fast"]),
    /requires selecting cursor/,
  );
});

test("review options reject flags as values while accepting explicit literal exclusion paths", () => {
  for (const flag of ["--exclude-path", "--claude-model", "--claude-config-dir", "--reviewers"]) {
    assert.throws(
      () => parseArgs([flag, "--all-reviewers"]),
      { message: `Missing value for ${flag}` },
    );
  }
  assert.deepEqual(parseArgs(["--exclude-path", "/--all-reviewers"]).excludePaths, ["--all-reviewers"]);
});

test("Claude config directory is explicit and home-relative paths are expanded", () => {
  const result = parseArgs(["--claude-config-dir", "~/.claude-appleid"]);
  assert.equal(result.claude.configDir, path.join(os.homedir(), ".claude-appleid"));
  assert.throws(
    () => parseArgs(["--claude-config-dir", ".claude-relative"]),
    /absolute path or start with ~\//,
  );
  assert.throws(
    () => parseArgs(["--claude-config-dir", "~another-user/.claude"]),
    /supports only ~ or ~\//,
  );
});

test("ambiguous legacy flags and invalid reviewer lists are rejected", () => {
  assert.throws(() => parseArgs(["--model", "opus"]), /Unsupported argument/);
  assert.throws(() => parseArgs(["--effort", "high"]), /Unsupported argument/);
  assert.throws(() => parseArgs(["--reviewers", "claude,claude"]), /Duplicate reviewer/);
  assert.throws(() => parseArgs(["--reviewers", "claude,grok"]), /Unknown reviewer/);
  assert.throws(() => parseArgs(["--reviewers", ""]), /Missing value/);
  assert.throws(
    () => parseArgs(["--all-reviewers", "--reviewers", "codex"]),
    /cannot be combined/,
  );
  assert.throws(
    () => parseArgs(["--all-reviewers", "--all-reviewers"]),
    /Duplicate argument/,
  );
});

test("provider effort levels are validated independently", () => {
  assert.throws(
    () => parseArgs(["--claude-effort", "ultra"]),
    /Unsupported --claude-effort/,
  );
  assert.throws(
    () => parseArgs(["--reviewers", "cursor", "--cursor-effort", "max"]),
    /Unsupported --cursor-effort/,
  );
  assert.throws(
    () => parseArgs(["--reviewers", "cursor", "--cursor-speed", "turbo"]),
    /Unsupported --cursor-speed/,
  );
  assert.throws(
    () => parseArgs(["--claude-file-access", "workspace"]),
    /Unsupported --claude-file-access/,
  );
});

test("CLI entrypoint works when the skill directory is reached through a symlink", (t) => {
  const temporaryDirectory = mkdtempSync(path.join(os.tmpdir(), "jig-review-options-link-"));
  t.after(() => rmSync(temporaryDirectory, { recursive: true, force: true }));
  const source = fileURLToPath(new URL(
    "../skills/panel-review/scripts/review-options.mjs",
    import.meta.url,
  ));
  const linkedScript = path.join(temporaryDirectory, "review-options.mjs");
  symlinkSync(source, linkedScript);

  const output = execFileSync(
    process.execPath,
    [
      linkedScript,
      "--reviewers",
      "cursor",
      "--cursor-effort",
      "medium",
      "--cursor-speed",
      "fast",
    ],
    { encoding: "utf8" },
  );
  assert.deepEqual(JSON.parse(output), {
    host: "codex",
    reviewers: ["cursor"],
    claude: null,
    codex: null,
    cursor: {
      effort: "medium",
      speed: "fast",
      model: "cursor-grok-4.6-medium-fast",
    },
    antigravity: null,
    excludePaths: [],
  });
});

test("Jig launchers select provider homes and imply the Codex CLI runtime", () => {
  const launched = parseArgs(["--claude-launcher", "auto", "--codex-launcher", "home:work"]);
  assert.equal(launched.claude.launcher, "auto");
  assert.deepEqual(launched.codex, { model: null, effort: null, runtime: "cli", launcher: "home:work" });
  assert.deepEqual(parseArgs(["--codex-runtime", "cli"]).codex, { model: null, effort: null, runtime: "cli", launcher: "none" });
  assert.equal(parseArgs(["--codex-effort", "ultra"]).codex.effort, "ultra", "native Codex keeps the host effort range");
  assert.equal(parseArgs(["--codex-runtime", "cli", "--codex-effort", "minimal"]).codex.effort, "minimal");
  assert.throws(() => parseArgs(["--codex-runtime", "cli", "--codex-effort", "ultra"]), /Unsupported --codex-effort value "ultra"\. Use minimal, low, medium, high, xhigh/);
  assert.throws(() => parseArgs(["--codex-effort", "minimal"]), /Unsupported --codex-effort value "minimal"\. Use low, medium, high, xhigh, max, ultra/);
  assert.equal(parseArgs(["--codex-effort", "minimal"], { deferCodexEffort: true }).codex.effort, "minimal");
  assert.throws(() => parseArgs(["--codex-runtime", "native", "--codex-launcher", "auto"]), /use --codex-runtime cli or omit --codex-runtime/);
  assert.throws(() => parseArgs(["--codex-runtime", "subagent"]), /Unsupported --codex-runtime value/);
  assert.throws(() => parseArgs(["--claude-launcher", "picker"]), /Unsupported --claude-launcher value "picker"/);
  assert.throws(() => parseArgs(["--claude-launcher", "home:work", "--claude-config-dir", "~/.claude-work"]), /cannot be combined with --claude-launcher/);
  assert.throws(() => parseArgs(["--reviewers", "claude", "--codex-launcher", "auto"]), /--codex-launcher requires selecting codex/);
  assert.throws(() => parseArgs(["--reviewers", "codex", "--claude-launcher", "auto"]), /--claude-launcher requires selecting claude/);
  assert.throws(() => parseArgs(["--reviewers", "cursor", "--codex-runtime", "cli"]), /--codex-runtime requires selecting codex/);
});

test("a Claude Code host reviews with Codex only through its CLI adapter", () => {
  const claudeHost = parseArgs(["--host", "claude"]);
  assert.equal(claudeHost.host, "claude");
  assert.deepEqual(claudeHost.reviewers, ["claude", "codex"]);
  assert.deepEqual(claudeHost.codex, { model: null, effort: null, runtime: "cli", launcher: "none" });
  assert.equal(parseArgs(["--host", "Claude", "--codex-effort", "minimal"]).codex.effort, "minimal", "the CLI effort range applies");
  assert.throws(() => parseArgs(["--host", "claude", "--codex-effort", "ultra"]), /Use minimal, low, medium, high, xhigh/);
  // An explicit native runtime would make a Claude subagent report as Codex.
  assert.throws(() => parseArgs(["--host", "claude", "--codex-runtime", "native"]), /Claude Code has no native Codex subagent/);
  assert.equal(parseArgs(["--host", "claude", "--codex-launcher", "auto"]).codex.runtime, "cli");
  assert.equal(parseArgs(["--host", "claude", "--reviewers", "claude"]).codex, null);
  assert.equal(parseArgs(["--host", "codex"]).codex.runtime, "native");
  assert.throws(() => parseArgs(["--host", "cursor"]), /Unsupported --host value "cursor"\. Use codex, claude, antigravity/);
  assert.throws(() => parseArgs(["--host", "claude", "--host", "codex"]), /Duplicate argument: --host/);
  assert.throws(() => parseArgs(["--host"]), /Missing value for --host/);
});

test("an Antigravity host keeps default reviewers and runs Codex only through its CLI adapter", () => {
  const antigravityHost = parseArgs(["--host", "antigravity"]);
  assert.equal(antigravityHost.host, "antigravity");
  assert.deepEqual(antigravityHost.reviewers, ["claude", "codex"]);
  assert.deepEqual(antigravityHost.codex, { model: null, effort: null, runtime: "cli", launcher: "none" });
  assert.equal(parseArgs(["--host", "Antigravity", "--codex-effort", "minimal"]).codex.effort, "minimal", "the CLI effort range applies");
  assert.throws(() => parseArgs(["--host", "antigravity", "--codex-effort", "ultra"]), /Use minimal, low, medium, high, xhigh/);
  assert.throws(() => parseArgs(["--host", "antigravity", "--codex-runtime", "native"]), /Antigravity has no native Codex subagent/);
  assert.equal(parseArgs(["--host", "antigravity", "--codex-launcher", "auto"]).codex.runtime, "cli");
  assert.equal(parseArgs(["--host", "antigravity", "--reviewers", "antigravity"]).codex, null);
});

test("an omitted host inside a Claude Code session earns a note beside the unchanged result", () => {
  const cli = fileURLToPath(new URL("../skills/panel-review/scripts/review-options.mjs", import.meta.url));
  const run = (args, env) => spawnSync(process.execPath,
    [cli, "--claude-launcher", "none", "--codex-launcher", "none", ...args], { env, encoding: "utf8" });
  const session = { ...process.env, CLAUDECODE: "1" };

  const unnamed = run([], session);
  assert.equal(unnamed.status, 0);
  assert.equal(unnamed.stderr, "review-options: note: CLAUDECODE is set and --host was not given, so the Codex host is assumed. Pass --host claude if Claude Code is running this skill.\n");
  // The marker never chooses the host: a Codex session started from a Claude Code shell inherits it.
  assert.deepEqual(JSON.parse(unnamed.stdout), JSON.parse(run([], process.env).stdout));
  assert.equal(JSON.parse(unnamed.stdout).host, "codex");
  for (const host of ["claude", "codex", "antigravity"]) assert.equal(run(["--host", host], session).stderr, "", host);
  assert.equal(run([], process.env).stderr, "");
  // A rejected command reports only its error.
  assert.equal(run(["--reviewers", "nobody"], session).stderr, 'review-options: Unknown reviewer "nobody". Use claude, codex, cursor, or antigravity.\n');

  const antigravitySession = { ...process.env, ANTIGRAVITY_AGENT: "1" };
  const unnamedAntigravity = run([], antigravitySession);
  assert.equal(unnamedAntigravity.status, 0);
  assert.equal(unnamedAntigravity.stderr, "review-options: note: ANTIGRAVITY_AGENT is set and --host was not given, so the Codex host is assumed. Pass --host antigravity if Antigravity is running this skill.\n");
  assert.deepEqual(JSON.parse(unnamedAntigravity.stdout), JSON.parse(run([], process.env).stdout));
  for (const host of ["claude", "codex", "antigravity"]) assert.equal(run(["--host", host], antigravitySession).stderr, "", host);

  assert.match(hostNote(["--reviewers", "claude"], { CLAUDECODE: "1" }), /--host was not given/);
  assert.equal(hostNote(["--host", "claude"], { CLAUDECODE: "1" }), null);
  assert.equal(hostNote(["--reviewers", "antigravity"], { ANTIGRAVITY_CONVERSATION_ID: "conv-1" }),
    "note: ANTIGRAVITY_CONVERSATION_ID is set and --host was not given, so the Codex host is assumed. Pass --host antigravity if Antigravity is running this skill.");
  assert.equal(hostNote([], { CLAUDECODE: "1", ANTIGRAVITY_AGENT: "1" }),
    "note: CLAUDECODE and ANTIGRAVITY_AGENT are set and --host was not given, so the Codex host is assumed. Pass --host claude or --host antigravity if that host is running this skill.");
  assert.equal(hostNote(["--host", "antigravity"], { ANTIGRAVITY_AGENT: "1" }), null);
  assert.equal(hostNote([], {}), null);
});

test("blank Claude namespaced options and invalid multi-field ordering preserve diagnostics", () => {
  assert.throws(() => parseArgs(["--claude-effort", " "]), /--claude-effort must not be blank\./);
  assert.throws(() => parseArgs(["--claude-file-access", " "]), /--claude-file-access must not be blank\./);
  assert.throws(() => parseArgs(["--claude-model", " ", "--claude-config-dir", "relative"]), /--claude-model must not be blank\./);
});
