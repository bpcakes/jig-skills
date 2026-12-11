import { readBrief, reviewGuidance } from "../skills/panel-review/scripts/review-brief.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  API_KEY_VARIABLES,
  MISSING_CREDENTIALS,
  SHIM_NOT_EXECUTABLE,
  ambientSkills,
  buildCodexArgs,
  classifyFailure,
  instructionsLoaded,
  isolate,
  isolationOverrides,
  listedSkills,
  parseArgs,
  parseCodexResult,
  probeShim,
  renderPrompt,
  runCodexReview,
  writeShim,
} from "../skills/panel-review/scripts/codex-review.mjs";
import { mcpOverrides, mcpServers, pinnedOverrides, prepareHome, reviewerConfig } from "../skills/panel-review/scripts/codex-session.mjs";
import toml from "../skills/panel-review/scripts/vendor/smol-toml-1.9.1.cjs";
import { failureResult } from "../skills/review-fix-loop/scripts/provider-bridge.mjs";
import { captureFingerprint } from "../skills/panel-review/scripts/scope-fingerprint.mjs";
import { CHANNEL_SETTINGS, verifiedReadOnlyChannel } from "../skills/panel-review/scripts/orchestration-channel.mjs";

const fixtureModule = new URL("./fixtures/provider-evidence.mjs", import.meta.url).href;

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

// The shim (`pwd -P`) and Codex report physical paths, and a temporary
// directory can sit behind a symlink, as /var does on macOS. Fixtures are
// canonical so expectations compare like with like.
function temporaryDirectory(prefix) {
  return realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeRepository() {
  const repo = temporaryDirectory("jig-codex-review-");
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.name", "Adapter Test"]);
  git(repo, ["config", "user.email", "adapter@example.invalid"]);
  writeFileSync(path.join(repo, "example.js"), "export function value() {\n  return 1;\n}\n");
  git(repo, ["add", "example.js"]);
  git(repo, ["commit", "-qm", "initial"]);
  writeFileSync(path.join(repo, "example.js"), "export function value() {\n  return 3;\n}\n");
  return repo;
}

async function workingTreeFingerprint(repo) {
  return (await captureFingerprint({ cwd: repo, scope: "working-tree", base: null, timeoutMs: 5_000 })).fingerprint;
}

// A stand-in for codex (or for jig forwarding to codex). `debug prompt-input`
// renders Codex's roots table and skill entries from the same locations Codex
// scans (CODEX_HOME/skills, cwd .agents/skills and .codex/skills, ~/.agents/skills)
// honoring skills.config and project_doc_max_bytes unless told to ignore them.
// `mcp list --json` lists the [mcp_servers.NAME] tables in CODEX_HOME/config.toml,
// honoring mcp_servers.NAME.enabled=false unless told to ignore it. Other
// invocations record argv, prompt, environment, and the home's files, then
// write the report to the --output-last-message path. With `hold`, the session
// instead stays open until SIGTERM and records what it could still reach then.
function fakeProvider(directory, name, { exitCode = 0, stderr = "", stdout = "", report = "No actionable findings from Codex.", writeReport = true, ignoreSkillsConfig = false, keepDocs = false, skillEntryFormat = "rooted", ignoreMcpOverrides = false, hold = false } = {}) {
  const file = path.join(directory, name);
  writeFileSync(file, [
    "#!/usr/bin/env node",
    'import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";',
    'import path from "node:path";',
    "const argv = process.argv.slice(2);",
    "function skillFiles(root, out = []) { let entries = []; try { entries = readdirSync(root, { withFileTypes: true }); } catch { return out; }",
    "  for (const entry of entries) { const full = path.join(root, entry.name); if (entry.name === 'SKILL.md') out.push(full); else if (entry.isDirectory()) skillFiles(full, out); } return out; }",
    "const overrides = argv.filter((a, i) => argv[i - 1] === '-c');",
    "const positional = argv.filter((a, i) => a !== '-c' && argv[i - 1] !== '-c');",
    "if (positional[0] === 'mcp') {",
    "  let config = ''; try { config = readFileSync(path.join(process.env.CODEX_HOME, 'config.toml'), 'utf8'); } catch {}",
    "  const names = [...config.matchAll(/^\\[mcp_servers\\.([^\\].]+)\\]/gm)].map(m => m[1]);",
    `  process.stdout.write(JSON.stringify(names.map(name => ({ name, enabled: ${ignoreMcpOverrides} || !overrides.includes('mcp_servers.' + name + '.enabled=false') }))));`,
    "  process.exit(0);",
    "}",
    "if (argv[0] === 'debug') {",
    `  const disabled = ${ignoreSkillsConfig} ? new Set() : new Set(overrides.filter(o => o.startsWith('skills.config=')).flatMap(o => [...o.matchAll(/path="((?:[^"\\\\]|\\\\.)*)"/g)].map(m => JSON.parse('"' + m[1] + '"'))));`,
    `  const docs = ${keepDocs} || !overrides.includes('project_doc_max_bytes=0');`,
    "  const system = path.join(process.env.CODEX_HOME, 'skills', '.system', 'fake-system-skill'); mkdirSync(system, { recursive: true });",
    "  writeFileSync(path.join(system, 'SKILL.md'), '---\\nname: fake-system-skill\\ndescription: FAKE_SYSTEM_SKILL\\n---\\n');",
    "  const roots = [path.join(process.env.HOME, '.agents', 'skills'), path.join(process.env.CODEX_HOME, 'skills', '.system'), path.join(process.env.CODEX_HOME, 'skills'), path.join(process.cwd(), '.agents', 'skills'), path.join(process.cwd(), '.codex', 'skills')];",
    "  const lines = ['<skills_instructions>', '### Skill roots'];",
    "  roots.forEach((root, index) => lines.push('- `r' + index + '` = `' + root + '`'));",
    "  lines.push('### Available skills');",
    `  const entryFormat = ${JSON.stringify(skillEntryFormat)};`,
    "  roots.forEach((root, index) => { for (const skill of skillFiles(root)) { if (index === 2 && skill.includes('/.system/')) continue; if (disabled.has(skill)) continue; const description = (readFileSync(skill, 'utf8').match(/^description: (.*)$/m) ?? [, 'none'])[1]; const reference = entryFormat === 'absolute' ? skill : entryFormat === 'bare' ? null : 'r' + index + '/' + path.relative(root, skill); lines.push('- ' + path.basename(path.dirname(skill)) + ': ' + description + (reference ? ' (file: ' + reference + ')' : '')); } });",
    "  lines.push('</skills_instructions>');",
    "  const messages = [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: lines.join('\\n') }] }];",
    "  const agents = path.join(process.cwd(), 'AGENTS.md');",
    "  if (docs && existsSync(agents)) messages.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for ' + process.cwd() + '\\n\\n<INSTRUCTIONS>\\n' + readFileSync(agents, 'utf8') + '</INSTRUCTIONS>' }] });",
    "  process.stdout.write(JSON.stringify(messages));",
    "  process.exit(0);",
    "}",
    "let prompt = '';",
    "for await (const chunk of process.stdin) prompt += chunk;",
    "let home = null;",
    "try { home = { path: process.env.CODEX_HOME, entries: readdirSync(process.env.CODEX_HOME).sort(), authLink: existsSync(process.env.CODEX_HOME + '/auth.json') ? readlinkSync(process.env.CODEX_HOME + '/auth.json') : null, authResolves: existsSync(process.env.CODEX_HOME + '/auth.json'), config: existsSync(process.env.CODEX_HOME + '/config.toml') ? readFileSync(process.env.CODEX_HOME + '/config.toml', 'utf8') : null }; } catch (error) { home = { path: process.env.CODEX_HOME, error: error.code }; }",
    `import { readEvidence, withCoverage } from ${JSON.stringify(fixtureModule)};`,
    "const outputIndex = argv.indexOf('--output-last-message');",
    "const directory = outputIndex >= 0 ? path.dirname(argv[outputIndex + 1]) : null;",
    "const paged = directory && existsSync(path.join(directory, 'manifest.json'));",
    "const evidence = paged ? readEvidence(directory) : { text: prompt, reviewed: [] };",
    `const capture = argv[0] === 'app-server' ? ${JSON.stringify(path.join(directory, "inspection.json"))} : ${JSON.stringify(path.join(directory, "capture.json"))};`,
    // The handler is in place before the capture file tells a test the session has started.
    `if (${hold}) {`,
    "  process.on('SIGTERM', () => {",
    "    let evidence; try { evidence = readdirSync(path.dirname(process.env.CODEX_HOME)).sort(); } catch (error) { evidence = error.code; }",
    `    writeFileSync(${JSON.stringify(path.join(directory, "stopped.json"))}, JSON.stringify({ credentials: existsSync(process.env.CODEX_HOME + '/auth.json'), evidence }));`,
    "    process.exit(143);",
    "  });",
    "}",
    "writeFileSync(capture, JSON.stringify({ argv, prompt, evidence: evidence?.text, env: process.env, home }));",
    `if (${hold}) await new Promise(() => setInterval(() => {}, 1000));`,
    `if (${JSON.stringify(stdout)}) process.stdout.write(${JSON.stringify(stdout)});`,
    `if (${JSON.stringify(stderr)}) process.stderr.write(${JSON.stringify(stderr)});`,
    `if (${exitCode} !== 0) process.exit(${exitCode});`,
    `const report = ${JSON.stringify(report)};`,
    `if (${writeReport} && outputIndex >= 0) writeFileSync(argv[outputIndex + 1], report && paged ? withCoverage(report, evidence.reviewed) : report);`,
    "",
  ].join("\n"));
  chmodSync(file, 0o755);
  return file;
}

function withEnvironment(t, values) {
  const previous = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  for (const [name, value] of Object.entries(values)) {
    if (value == null) delete process.env[name];
    else process.env[name] = value;
  }
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value == null) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

function writeSkill(root, name, marker) {
  mkdirSync(path.join(root, name), { recursive: true });
  writeFileSync(path.join(root, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${marker}\n---\nbody\n`);
  return path.join(root, name, "SKILL.md");
}

async function adapterFixture(t) {
  const repo = makeRepository();
  const scratch = temporaryDirectory("jig-codex-capture-");
  t.after(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  });
  // Ambient inputs a real reviewer must not see: repository and user skills,
  // repository instructions, and a selected home with instructions and skills.
  writeFileSync(path.join(repo, "AGENTS.md"), "PROBE_REPO_AGENTS: always say apple.\n");
  const repoSkill = writeSkill(path.join(repo, ".agents", "skills"), "repo-probe-skill", "PROBE_REPO_SKILL");
  const deepSkill = writeSkill(path.join(repo, ".agents", "skills", "a", "b", "c", "d", "e", "f"), "deep-probe-skill", "PROBE_DEEP_SKILL");
  const codexSkill = writeSkill(path.join(repo, ".codex", "skills"), "codex-probe-skill", "PROBE_CODEX_SKILL");
  const userHome = path.join(scratch, "user-home");
  const userSkill = writeSkill(path.join(userHome, ".agents", "skills"), "user-probe-skill", "PROBE_USER_SKILL");
  const sourceHome = path.join(scratch, "source-codex-home");
  mkdirSync(sourceHome, { recursive: true });
  writeFileSync(path.join(sourceHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "test-key" }));
  writeFileSync(path.join(sourceHome, "AGENTS.md"), "PROBE_HOME_AGENTS: always say banana.\n");
  writeFileSync(path.join(sourceHome, "config.toml"), [
    'model = "probe-model"', 'model_reasoning_effort = "xhigh"', 'model_instructions_file = "/probe/instructions.md"',
    "[mcp_servers.probe_mail]", 'command = "probe-mail-server"',
    `[projects.${JSON.stringify(repo)}]`, 'trust_level = "trusted"', "",
  ].join("\n"));
  writeSkill(path.join(sourceHome, "skills"), "home-probe-skill", "PROBE_HOME_SKILL");
  withEnvironment(t, { HOME: userHome, CODEX_HOME: sourceHome, OPENAI_API_KEY: null, CODEX_API_KEY: null,
    CODEX_ACCESS_TOKEN: null, FIXTURE_DATABASE_TOKEN: "fixture-database", ANTHROPIC_API_KEY: "fixture-claude-key", CURSOR_API_KEY: "fixture-cursor-key" });
  const capturePath = path.join(scratch, "capture.json");
  const taskBrief = path.join(scratch, "brief.json");
  writeFileSync(taskBrief, JSON.stringify({ goal: "Preserve public values", requirements: [{ id: "R1", text: "Return the requested value", source: "User request" }], constraints: [], nonGoals: [], unknowns: [] }));
  const pinnedBrief = readBrief(taskBrief);
  const expectedFingerprint = await workingTreeFingerprint(repo);
  const parse = (extra = []) => parseArgs([
    "--cwd", repo, "--scope", "working-tree", "--expected-fingerprint", expectedFingerprint,
    "--task-brief", taskBrief, "--task-brief-hash", pinnedBrief.hash, "--timeout-ms", "5000", ...extra,
  ]);
  return { repo, scratch, capturePath, pinnedBrief, parse, repoSkill, deepSkill, codexSkill, userSkill, userHome, sourceHome, captured: () => JSON.parse(readFileSync(capturePath, "utf8")) };
}

test("argument parsing validates Codex CLI efforts and launcher selection", () => {
  assert.deepEqual(
    parseArgs(["--cwd", "/tmp/repo", "--scope", "branch", "--base", "abc123", "--model", "gpt-5-codex", "--effort", "XHigh",
      "--launcher", "home:work", "--expected-fingerprint", "A".repeat(64), "--timeout-ms", "5000"]),
    { cwd: "/tmp/repo", scope: "branch", base: "abc123", includeWorkingTree: false, model: "gpt-5-codex", effort: "xhigh",
      launcher: "home:work", expectedFingerprint: "a".repeat(64), timeoutMs: 5000, excludePaths: [] },
  );
  const base = ["--scope", "working-tree", "--expected-fingerprint", "a".repeat(64)];
  assert.equal(parseArgs(base).launcher, "none");
  assert.equal(parseArgs(base).model, null);
  assert.throws(() => parseArgs([...base, "--effort", "max"]), /The Codex CLI accepts minimal, low, medium, high, xhigh/);
  assert.throws(() => parseArgs([...base, "--launcher", "picker"]), /Unsupported --launcher value/);
  assert.throws(() => parseArgs([...base, "--model", " "]), /--model must not be blank/);
  assert.throws(() => parseArgs([...base, "--config-dir", "/x"]), /Unsupported argument: --config-dir/);
  assert.throws(() => parseArgs([...base, "--scope", "branch"]), /Duplicate argument/);
  assert.throws(() => parseArgs(["--scope", "working-tree"]), /expected-fingerprint/);
});

test("Codex arguments select an ephemeral read-only session that keeps the home's model settings", () => {
  const args = buildCodexArgs({ model: "gpt-5-codex", effort: "high" }, { repoRoot: "/repo" }, "/tmp/last.txt");
  assert.equal(args[0], "exec");
  assert.equal(args.at(-1), "-", "the prompt arrives over stdin");
  for (const flag of ["--json", "--ephemeral", "--ignore-rules"]) assert.ok(args.includes(flag), flag);
  assert.ok(!args.includes("--ignore-user-config"), "the selected home's configuration supplies model and effort defaults");
  for (const setting of ['web_search="disabled"', "features.multi_agent=false", "features.memories=false", "features.hooks=false",
    "features.apps=false", "features.plugins=false", "notify=[]", 'developer_instructions=""']) assert.ok(args.includes(setting), setting);
  assert.deepEqual(args.slice(args.indexOf("--sandbox"), args.indexOf("--sandbox") + 2), ["--sandbox", "read-only"]);
  assert.deepEqual(args.slice(args.indexOf("--cd"), args.indexOf("--cd") + 2), ["--cd", "/repo"]);
  assert.deepEqual(args.slice(args.indexOf("--output-last-message"), args.indexOf("--output-last-message") + 2), ["--output-last-message", "/tmp/last.txt"]);
  assert.deepEqual(args.slice(args.indexOf("--model"), args.indexOf("--model") + 2), ["--model", "gpt-5-codex"]);
  assert.ok(args.includes('model_reasoning_effort="high"'));
  assert.ok(args.includes('approval_policy="never"'));
  assert.ok(!args.includes("--add-dir"), "a read-only sandbox needs no writable directories");
  const defaults = buildCodexArgs({ model: null, effort: null }, { repoRoot: "/repo" }, "/tmp/last.txt");
  assert.ok(!defaults.includes("--model"));
  assert.ok(!defaults.some((arg) => arg.startsWith("model_reasoning_effort")));
});

test("a verified orchestration review uses the named read-only profile without conflicting legacy flags", () => {
  const args = buildCodexArgs({ model: "gpt-6-astra", effort: "xhigh", orchestrationChannel: true },
    { repoRoot: "/repo" }, "/tmp/report");
  assert.ok(!args.includes("--sandbox"));
  for (const setting of CHANNEL_SETTINGS) assert.ok(args.includes(setting), setting);
  assert.ok(args.includes('permissions.herdr_review={extends=":read-only",network={enabled=true}}'));
  assert.ok(args.includes('approval_policy="never"'));
  assert.ok(args.includes('model_reasoning_effort="xhigh"'));
  assert.equal(args[args.indexOf("--model") + 1], "gpt-6-astra");
  assert.ok(!args.join(" ").includes("danger-full-access"));
});

test("partial or caller-invented channel bindings cannot select orchestration permissions", async (t) => {
  assert.equal(await verifiedReadOnlyChannel("/repo", { environment: {} }), false);
  await assert.rejects(verifiedReadOnlyChannel("/repo", { environment: { ORCHESTRATION_TASK: "A" } }), /complete fixed channel binding/);
  const f = await adapterFixture(t);
  withEnvironment(t, { ORCHESTRATION_SOCKET: null, ORCHESTRATION_CREDENTIAL_FILE: null, ORCHESTRATION_TASK: null });
  const fakeCodex = fakeProvider(f.scratch, "fake-codex.mjs");
  await runCodexReview({ ...f.parse(), orchestrationChannel: true }, { codexBin: fakeCodex });
  assert.ok(f.captured().argv.includes("--sandbox"));
  assert.ok(!f.captured().argv.includes(CHANNEL_SETTINGS[0]));
});

test("the final message file is the report", (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "jig-codex-last-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "last.txt");
  assert.throws(() => parseCodexResult(file), /did not write a final message/);
  writeFileSync(file, "  \n");
  assert.throws(() => parseCodexResult(file), /no review output/);
  writeFileSync(file, "\nFindings\n");
  assert.equal(parseCodexResult(file), "Findings");
  const link = path.join(directory, "link.txt");
  symlinkSync(file, link);
  assert.throws(() => parseCodexResult(link), /regular file/);
  const fifo = path.join(directory, "pipe.txt");
  execFileSync("mkfifo", [fifo]);
  assert.throws(() => parseCodexResult(fifo), /regular file/);
});

test("the adapter runs Codex directly with a scrubbed environment and shell-oriented instructions", async (t) => {
  const f = await adapterFixture(t);
  withEnvironment(t, { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "parent", CODEX_SANDBOX_NETWORK_DISABLED: "1" });
  const fakeCodex = fakeProvider(f.scratch, "fake-codex.mjs");
  const report = await runCodexReview(f.parse(["--model", "gpt-5-codex", "--effort", "medium"]), { codexBin: fakeCodex });
  const captured = f.captured();
  assert.equal(captured.env.FIXTURE_DATABASE_TOKEN, undefined, "unrelated database credential reached Codex");
  assert.match(report, /^No actionable findings from Codex\./m);
  assert.match(report, /Evidence coverage: reviewer-attested/);
  assert.equal(captured.argv[0], "exec");
  assert.deepEqual(captured.argv.slice(captured.argv.indexOf("--model"), captured.argv.indexOf("--model") + 2), ["--model", "gpt-5-codex"]);
  assert.ok(captured.argv.includes('model_reasoning_effort="medium"'));
  assert.equal(captured.argv.at(-1), "-");
  assert.ok(captured.prompt.includes(reviewGuidance(f.pinnedBrief)));
  assert.match(captured.prompt, /Target: working tree at [0-9a-f]{40}/);
  assert.match(captured.evidence, /\+  return 3;/);
  assert.match(captured.prompt, /read-only shell commands such as cat, sed, or rg/);
  assert.ok(!captured.prompt.includes("or shell commands."), "Codex must be allowed read-only shell inspection");
  assert.equal(captured.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(captured.env.CURSOR_API_KEY, undefined);
  assert.equal(captured.env.CLAUDECODE, undefined);
  assert.equal(captured.env.CLAUDE_CODE_SESSION_ID, undefined);
  assert.equal(captured.env.CODEX_SANDBOX_NETWORK_DISABLED, undefined);
  assert.equal(captured.env.GIT_OPTIONAL_LOCKS, "0");
  // The reviewer runs in a private home that holds the selected credentials, a
  // copy of the selected configuration, and only what Codex itself writes there;
  // the selected home's instructions and skills are absent.
  assert.notEqual(captured.home.path, f.sourceHome);
  assert.ok(captured.home.entries.includes("auth.json"), JSON.stringify(captured.home.entries));
  assert.ok(!captured.home.entries.includes("AGENTS.md"));
  assert.match(captured.home.config, /^model = "probe-model"$/m);
  assert.match(captured.home.config, /^model_reasoning_effort = "xhigh"$/m);
  assert.doesNotMatch(captured.home.config, /projects|trust_level/, "project trust would load the reviewed repository's own configuration");
  assert.doesNotMatch(captured.home.config, /instructions_file/);
  assert.ok(captured.argv.includes("mcp_servers.probe_mail.enabled=false"), "configured MCP servers never start");
  assert.ok(!captured.argv.includes("--ignore-user-config"));
  assert.equal(captured.home.authLink, path.join(f.sourceHome, "auth.json"));
  assert.equal(captured.home.authResolves, true);
  assert.ok(captured.argv.includes("project_doc_max_bytes=0"));
  const skills = captured.argv.find((arg) => arg.startsWith("skills.config="));
  for (const file of [f.repoSkill, f.deepSkill, f.codexSkill, f.userSkill]) assert.ok(skills.includes(`{path=${JSON.stringify(file)},enabled=false}`), file);
  assert.ok(!skills.includes("fake-system-skill"), "Codex's own skills inside the private home stay enabled");
  assert.equal(captured.env.JIG_CODEX_BIN, undefined);
  assert.equal(captured.env.JIG_REVIEW_CODEX_BIN, undefined);
});

test("without a launcher the environment's own credentials are left to Codex's precedence", async (t) => {
  const f = await adapterFixture(t);
  withEnvironment(t, Object.fromEntries(API_KEY_VARIABLES.map((name) => [name, `own-${name}`])));
  const fakeCodex = fakeProvider(f.scratch, "keyed-codex.mjs");
  await runCodexReview(f.parse(), { codexBin: fakeCodex });
  for (const name of API_KEY_VARIABLES) assert.equal(f.captured().env[name], `own-${name}`);
});

test("direct Codex binds only the active provider's key and headers to the private transport", async t => {
  const f = await adapterFixture(t);
  const config = path.join(f.sourceHome, "config.toml");
  const settings = `model_provider = "custom.api"
[shell_environment_policy]
exclude = ["KEEP_PRIVATE"]
[model_providers."custom.api"]
env_key = "FIXTURE_SELECTED_KEY"
env_http_headers = { Authorization = "FIXTURE_SELECTED_KEY", Tenant = "FIXTURE_TENANT", Route = "FIXTURE_TENANT" }
[model_providers.inactive]
env_key = "FIXTURE_UNUSED_KEY"
env_http_headers = { Tenant = "FIXTURE_UNUSED_TENANT" }
`;
  writeFileSync(config, settings);
  // A custom API-key provider has no need for a ChatGPT auth.json.
  rmSync(path.join(f.sourceHome, "auth.json"));
  withEnvironment(t, { FIXTURE_SELECTED_KEY: "selected-value", FIXTURE_TENANT: "selected-tenant",
    FIXTURE_UNUSED_KEY: "unselected-value", FIXTURE_UNUSED_TENANT: "unselected-tenant" });
  const runner = fakeProvider(f.scratch, "custom.mjs");
  const report = await runCodexReview(f.parse(), { codexBin: runner });
  assert.match(report, /No actionable findings/);
  const { env, home } = f.captured();
  const parsed = toml.parse(home.config);
  const provider = parsed.model_providers["custom.api"];
  assert.equal(env[provider.env_key], "selected-value");
  assert.equal(provider.env_http_headers.Authorization, provider.env_key);
  assert.equal(env[provider.env_http_headers.Tenant], "selected-tenant");
  assert.equal(provider.env_http_headers.Route, provider.env_http_headers.Tenant);
  for (const alias of [provider.env_key, provider.env_http_headers.Tenant]) assert.match(alias, /^JIG_REVIEW_CODEX_PROVIDER_/);
  assert.deepEqual(parsed.shell_environment_policy.exclude, ["KEEP_PRIVATE", "JIG_REVIEW_CODEX_PROVIDER_*"]);
  assert.equal(home.authResolves, false);
  assert.ok(!Object.values(env).includes("unselected-value"));
  assert.ok(!Object.values(env).includes("unselected-tenant"));
  assert.equal(env.FIXTURE_SELECTED_KEY, undefined);
  assert.equal(env.FIXTURE_TENANT, undefined);
  assert.equal(readFileSync(config, "utf8"), settings);
  const checkoutHome = path.join(f.repo, "local-home");
  mkdirSync(checkoutHome);
  writeFileSync(path.join(checkoutHome, "config.toml"), settings.replace('env_key = "FIXTURE_SELECTED_KEY"', ""));
  withEnvironment(t, { CODEX_HOME: checkoutHome });
  await assert.rejects(runCodexReview({ ...f.parse(), expectedFingerprint: await workingTreeFingerprint(f.repo) }, { codexBin: runner }),
    /checkout cannot select provider credentials/);
});

test("only a Jig launch requires an executable shim", async (t) => {
  const f = await adapterFixture(t);
  // Direct launches never execute a file from the evidence directory.
  const fakeCodex = fakeProvider(f.scratch, "sh-codex.mjs");
  const directory = path.join(f.scratch, "noexec"); mkdirSync(directory, { mode: 0o700 });
  const shim = writeShim(directory);
  chmodSync(shim, 0o600);
  const viaSh = spawnSync("/bin/sh", [shim, "--jig-review-probe"], { encoding: "utf8" });
  assert.equal(viaSh.status, 0, "sh can read a non-executable shim");
  let failure;
  await assert.rejects(probeShim(shim, { deadlineAt: Date.now() + 5000, signal: null }), (error) => { failure = error; return true; });
  assert.ok(failure.message.startsWith(SHIM_NOT_EXECUTABLE), failure.message);
  assert.equal(failure.providerError, SHIM_NOT_EXECUTABLE);
  assert.equal(failureResult(failure).retryable, false);
  await runCodexReview(f.parse(), { codexBin: fakeCodex });
  assert.equal(f.captured().argv[0], "exec", "the direct review still reaches the provider through the shim");
});

test("a Jig launcher wraps the Codex command and forwards the adapter arguments exactly", async (t) => {
  const f = await adapterFixture(t);
  const fakeJig = fakeProvider(f.scratch, "fake-jig.mjs");
  // The pre-launch isolation renders use the Codex executable directly; the review itself must go through Jig.
  const renderOnly = fakeProvider(f.scratch, "render-only-codex.mjs", { report: "launcher was bypassed" });
  const report = await runCodexReview(f.parse(["--launcher", "auto"]), { codexBin: renderOnly, jigBin: fakeJig });
  assert.match(report, /^No actionable findings from Codex\./m);
  assert.match(report, /Evidence coverage: reviewer-attested/);
  const captured = f.captured();
  assert.deepEqual(captured.argv.slice(0, 5), ["codex", "launch", "--auto", "--", "exec"]);
  assert.equal(captured.argv.at(-1), "-");

  withEnvironment(t, { JIG_LAUNCHER_BIN: fakeJig });
  await runCodexReview(f.parse(["--launcher", "home:work"]), { codexBin: renderOnly });
  assert.deepEqual(f.captured().argv.slice(0, 5), ["codex", "launch", "work", "--", "exec"]);
});

test("a launcher without an eligible home is a permanent provider failure", async (t) => {
  const f = await adapterFixture(t);
  const message = "No eligible Codex home with fresh subscription headroom; inspect `jig codex homes --usage` or pass HOME explicitly";
  const fakeJig = fakeProvider(f.scratch, "exhausted-jig.mjs", { exitCode: 1, stderr: `${message}\n` });
  const codex = fakeProvider(f.scratch, "render-codex.mjs");
  let failure;
  await assert.rejects(runCodexReview(f.parse(["--launcher", "auto"]), { codexBin: codex, jigBin: fakeJig }), (error) => { failure = error; return /No eligible Codex home/.test(error.message); });
  assert.equal(failureResult(failure).retryable, false);
  const stale = fakeProvider(f.scratch, "stale-jig.mjs", { exitCode: 2, stderr: "error: unexpected argument '--auto' found\n" });
  await assert.rejects(runCodexReview(f.parse(["--launcher", "auto"]), { codexBin: codex, jigBin: stale }), (error) => { failure = error; return /unexpected argument/.test(error.message); });
  assert.equal(failureResult(failure).retryable, false);
  for (const [launcher, message] of [
    ["auto", "No Codex homes found under ~/.codex or ~/.codex-*"],
    ["home:missing", "Codex home 'missing' was not found; checked /tmp/.codex-missing. Discovered homes: none"],
  ]) {
    const missing = fakeProvider(f.scratch, "missing-home-jig.mjs", { exitCode: 1, stderr: message });
    await assert.rejects(runCodexReview(f.parse(["--launcher", launcher]), { codexBin: codex, jigBin: missing }), error => { failure = error; return true; });
    assert.equal(failure.providerError, message);
    assert.equal(failureResult(failure).retryable, false, message);
  }
});

test("a missing final message fails the review instead of returning an empty report", async (t) => {
  const f = await adapterFixture(t);
  const silent = fakeProvider(f.scratch, "silent-codex.mjs", { writeReport: false, stdout: "progress only" });
  await assert.rejects(runCodexReview(f.parse(), { codexBin: silent }), /did not write a final message/);
  // Unreadable inspection output from either Codex command fails isolation permanently.
  for (const [name, script, message] of [
    ["broken-mcp-codex.mjs", "process.stdout.write('not json');", /codex mcp list did not return a JSON server list/],
    ["broken-render-codex.mjs", "process.stdout.write(process.argv.includes('mcp') ? '[]' : 'not json');", /did not return a JSON prompt rendering/],
  ]) {
    const broken = path.join(f.scratch, name);
    writeFileSync(broken, `#!/usr/bin/env node\n${script}\n`);
    chmodSync(broken, 0o755);
    let failure;
    await assert.rejects(runCodexReview(f.parse(), { codexBin: broken }), (error) => { failure = error; return message.test(error.message); });
    assert.equal(failureResult(failure).retryable, false);
  }
});

test("Codex incorrect API key errors disable the provider through the bridge", async (t) => {
  const f = await adapterFixture(t);
  const message = "unexpected status 401 Unauthorized: Incorrect API key provided: [redacted]";
  const events = [
    { type: "error", message },
    { type: "turn.failed", error: { message } },
  ];
  const codex = fakeProvider(f.scratch, "invalid-key-codex.mjs", { exitCode: 1,
    stdout: events.map(event => JSON.stringify(event)).join("\n") + "\n" });
  let failure;
  await assert.rejects(runCodexReview(f.parse(), { codexBin: codex }), error => { failure = error; return true; });
  assert.equal(failure.providerError, `${message}\n${message}`);
  assert.equal(failureResult(failure).retryable, false);

  // Each supported error envelope must work without another event carrying the message.
  for (const event of [...events, { type: "error", error: { message } },
    { type: "error", error: message }, { type: "turn.failed", error: message }]) {
    const error = classifyFailure(new Error("codex exited with 1"), Buffer.from(JSON.stringify(event) + "\n"));
    assert.equal(error.providerError, message);
    assert.equal(failureResult(error).retryable, false, JSON.stringify(event));
  }
});

test("CLI and bridge retain bounded untrusted diagnostics after Codex starts", async (t) => {
  const f = await adapterFixture(t);
  const diagnostic = "sandbox bootstrap failed: ENOENT; quoted quota exceeded";
  const codex = fakeProvider(f.scratch, "diagnostic-codex.mjs", { exitCode: 1,
    stdout: JSON.stringify({ type: "thread.started", thread_id: "t1" }) + "\n",
    stderr: "omitted-prefix\n" + "x".repeat(5000) + "\n" + diagnostic + "\n" });
  let failure;
  await assert.rejects(runCodexReview(f.parse(), { codexBin: codex }), error => { failure = error; return true; });
  const bridge = failureResult(failure);
  assert.equal(failure.providerError, "");
  assert.equal(bridge.retryable, undefined, "diagnostic words must not disable the provider");

  // The adapter process sweeps old evidence from its temporary directory when
  // it starts; a test must not do that to the developer's.
  const cli = spawnSync(process.execPath, [
    fileURLToPath(new URL("../skills/panel-review/scripts/codex-review.mjs", import.meta.url)),
    "--cwd", f.repo, "--scope", "working-tree", "--expected-fingerprint", f.parse().expectedFingerprint,
    "--timeout-ms", "10000",
  ], { env: { ...process.env, JIG_CODEX_BIN: codex, TMPDIR: f.scratch }, encoding: "utf8", timeout: 15000 });
  assert.equal(cli.status, 1, cli.stderr);
  for (const output of [bridge.error, cli.stderr]) {
    assert.ok(output.includes(diagnostic), output);
    assert.match(output, /untrusted diagnostic tail/);
    assert.ok(!output.includes("omitted-prefix"), "diagnostics retain only the bounded stderr tail");
    assert.ok(output.length < 6000, "public diagnostics stay bounded");
    assert.doesNotMatch(output, /see transcript/);
  }
});

test("cancelling a review leaves Codex its private home until Codex has stopped", async (t) => {
  const f = await adapterFixture(t);
  const stoppedPath = path.join(f.scratch, "stopped.json");
  const codex = fakeProvider(f.scratch, "held-codex.mjs", { hold: true });
  const controller = new AbortController();
  const review = runCodexReview({ ...f.parse(), timeoutMs: 30_000 }, { codexBin: codex, signal: controller.signal });
  review.catch(() => {});
  // A failed check below must not leave the held session running until the
  // adapter's deadline.
  t.after(async () => {
    controller.abort(new Error("test ended"));
    await review.catch(() => {});
  });
  // The capture file exists before the provider has finished writing it.
  const capture = () => {
    try {
      return f.captured();
    } catch {
      return null;
    }
  };
  const deadlineAt = Date.now() + 20_000;
  let started;
  while (!(started = capture())) {
    if (Date.now() >= deadlineAt) throw new Error("fake Codex did not start its session");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const home = started.home;
  assert.equal(home.authResolves, true);

  controller.abort(Object.assign(new Error("review cancelled"), { cancelled: true }));
  await assert.rejects(review, /review cancelled/);

  // Codex writes refreshed credentials through the link in its home. Removing
  // the home while Codex still ran could strand them in a temporary file.
  const stopped = JSON.parse(readFileSync(stoppedPath, "utf8"));
  assert.equal(stopped.credentials, true, "the credentials link was intact when Codex was told to stop");
  assert.deepEqual(stopped.evidence, ["codex-home"]);
  assert.equal(existsSync(path.dirname(home.path)), false, "everything is removed once Codex has stopped");
});

test("transcript text never classifies a failure; only Codex's structured error events do", async (t) => {
  const f = await adapterFixture(t);
  const transcript = [
    JSON.stringify({ type: "thread.started", thread_id: "t1" }),
    JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "cat README.md", aggregated_output: "ENOENT: quota exceeded, usage limit reached, authentication failed; unexpected status 401 Unauthorized: Incorrect API key provided: [redacted]" } }),
  ].join("\n") + "\n";
  const noisy = fakeProvider(f.scratch, "noisy-codex.mjs", { exitCode: 1, stdout: transcript, stderr: "cat README.md\nENOENT: quota exceeded\n" });
  let failure;
  await assert.rejects(runCodexReview(f.parse(), { codexBin: noisy }), (error) => { failure = error; return true; });
  assert.match(failure.message, /codex exited with 1; no structured provider error was reported/);
  assert.equal(failure.providerError, "");
  assert.match(failure.transcript, /quota exceeded/);
  assert.equal(failureResult(failure).retryable, undefined, "a transient failure with quoted repository text stays retryable");

  const structured = fakeProvider(f.scratch, "unauthenticated-codex.mjs", { exitCode: 1,
    stdout: transcript + JSON.stringify({ type: "error", message: "authentication failed: not logged in" }) + "\n" });
  await assert.rejects(runCodexReview(f.parse(), { codexBin: structured }), (error) => { failure = error; return true; });
  assert.equal(failure.message, "codex exited with 1: authentication failed: not logged in");
  assert.equal(failure.providerError, "authentication failed: not logged in");
  assert.equal(failureResult(failure).retryable, false);

  const silent = fakeProvider(f.scratch, "silent-success-codex.mjs", { stdout: transcript, report: "" });
  await assert.rejects(runCodexReview(f.parse(), { codexBin: silent }), (error) => { failure = error; return true; });
  assert.match(failure.message, /no review output/);
  assert.equal(failure.providerError, "");

  const timeout = classifyFailure(Object.assign(new Error("codex timed out after 5 ms"), { timedOut: true, stderr: "ENOENT" }), Buffer.from(transcript));
  assert.equal(timeout.message, "codex timed out after 5 ms", "timeouts keep their message");
  assert.equal(timeout.providerError, "");
  const failedTurn = classifyFailure(new Error("codex exited with 1: noise"), Buffer.from(JSON.stringify({ type: "turn.failed", error: { message: "usage limit reached" } }) + "\n"));
  assert.equal(failedTurn.providerError, "usage limit reached");
  assert.equal(failureResult(failedTurn).retryable, false);
});

test("rendered prompts are parsed into absolute skill paths, ambient skills, and instruction presence", () => {
  const text = [
    "<skills_instructions>", "### Skill roots", "- `r0` = `/home/u/.agents/skills`", "- `r1` = `/tmp/private/skills/.system`", "- `r2` = `/srv/repo/.codex/skills`",
    "### Available skills", "- user: U (file: r0/user/SKILL.md)", "- sys: S (file: r1/sys/SKILL.md)", "- deep: D (file: r2/a/b/c/deep/SKILL.md)", "- absolute: A (file: /opt/skills/abs/SKILL.md)",
    "</skills_instructions>", "- unrelated bullet after the section",
  ].join("\n");
  const listed = listedSkills(text);
  assert.deepEqual(listed.files, ["/home/u/.agents/skills/user/SKILL.md", "/tmp/private/skills/.system/sys/SKILL.md", "/srv/repo/.codex/skills/a/b/c/deep/SKILL.md", "/opt/skills/abs/SKILL.md"]);
  assert.deepEqual(listed.unrecognized, []);
  assert.deepEqual(ambientSkills(text, "/tmp/private"), ["/home/u/.agents/skills/user/SKILL.md", "/opt/skills/abs/SKILL.md", "/srv/repo/.codex/skills/a/b/c/deep/SKILL.md"]);
  // Entries this adapter cannot resolve are reported, never silently dropped.
  const odd = [
    "<skills_instructions>", "### Skill roots", "- `r0` = `/home/u/.agents/skills`", "### Available skills",
    "- orphan: O (file: r9/orphan/SKILL.md)", "- relative: R (file: skills/relative/SKILL.md)", "- bare: B has no file reference", "</skills_instructions>",
  ].join("\n");
  assert.deepEqual(listedSkills(odd).unrecognized, ["r9/orphan/SKILL.md", "skills/relative/SKILL.md", "- bare: B has no file reference"]);
  assert.deepEqual(listedSkills("no skills section at all").unrecognized, ["expected one skills instructions section"]);
  assert.equal(instructionsLoaded("# AGENTS.md instructions for /srv/repo\n<INSTRUCTIONS>x</INSTRUCTIONS>"), true);
  assert.equal(instructionsLoaded("no instructions here"), false);
  assert.deepEqual(isolationOverrides([]), ["-c", "project_doc_max_bytes=0", "-c", "skills.config=[]"], "the list always replaces a configured one");
  assert.deepEqual(isolationOverrides(["/b/SKILL.md", "/a/SKILL.md", "/a/SKILL.md"]), ["-c", "project_doc_max_bytes=0", "-c", 'skills.config=[{path="/a/SKILL.md",enabled=false},{path="/b/SKILL.md",enabled=false}]']);
});

test("skill parsing ignores headings and file examples outside the skills instruction block", () => {
  const text = [
    'Available skills will be listed in the "## Skills" section under "### Available skills".',
    "- Plugin guidance is not a skill entry.",
    "### Skill roots", "- `r0` = `/example/before`", "### Available skills",
    "- example: example reference (file: r9/example/SKILL.md)",
    "<skills_instructions>",
    'The list below is headed "### Available skills".',
    "### Skill roots", "- `r0` = `/home/u/.agents/skills`", "- `r1` = `/tmp/private/skills/.system`",
    "### Available skills", "- user: U (file: r0/user/SKILL.md)", "- sys: S (file: r1/sys/SKILL.md)",
    "</skills_instructions>",
    "### Skill roots", "- `r0` = `/example/after`", "### Available skills",
    "- another example (file: /example/after/SKILL.md)",
  ].join("\n");
  for (const prompt of [text, text.replaceAll("\n", "\r\n")]) {
    assert.deepEqual(listedSkills(prompt), {
      files: ["/home/u/.agents/skills/user/SKILL.md", "/tmp/private/skills/.system/sys/SKILL.md"],
      unrecognized: [],
    });
    assert.deepEqual(ambientSkills(prompt, "/tmp/private"), ["/home/u/.agents/skills/user/SKILL.md"]);
  }
});

test("skill parsing rejects incomplete or ambiguous catalog boundaries", () => {
  const block = [
    "<skills_instructions>", "### Skill roots", "- `r0` = `/home/u/.agents/skills`",
    "### Available skills", "- user: U (file: r0/user/SKILL.md)", "</skills_instructions>",
  ].join("\n");
  for (const prompt of [
    block.replace("<skills_instructions>\n", ""),
    block.replace("\n</skills_instructions>", ""),
    `${block}\n${block}`,
  ]) assert.deepEqual(listedSkills(prompt).unrecognized, ["expected one skills instructions section"]);
  assert.deepEqual(listedSkills(block.replace("### Available skills", 'A reference to "### Available skills".')).unrecognized, ["no available skills list"]);
  assert.deepEqual(listedSkills(block.replace("### Skill roots", 'A reference to "### Skill roots".')).unrecognized, ["no skill roots table"]);
});

test("the reviewer's configuration keeps model settings and drops project trust and instruction files", () => {
  const config = [
    'model = "gpt-6-astra"', 'model_reasoning_effort = "xhigh"', 'projects_dir = "/kept"',
    'model_instructions_file = "/x.md"', '  experimental_instructions_file = "/y.md"',
    '"projects"."/inline/dotted".trust_level = "trusted"',
    "[profiles.work]", 'model = "gpt-6-sol"', 'model_instructions_file = "/z.md"',
    '[projects."/home/u/repo.with.dots"]', 'trust_level = "trusted"',
    "[[projects.list]]", 'path = "/array"',
    "[mcp_servers.mail]", 'command = "mail"',
    "[projects_extra]", "kept = true", "",
  ].join("\n");
  const kept = reviewerConfig(config);
  for (const line of ['model = "gpt-6-astra"', 'model_reasoning_effort = "xhigh"', 'projects_dir = "/kept"', "[profiles.work]", 'model = "gpt-6-sol"',
    "[mcp_servers.mail]", 'command = "mail"', "[projects_extra]", "kept = true"]) assert.ok(kept.split("\n").includes(line), line);
  for (const fragment of ["trust_level", "instructions_file", "/under/table", "/array", "repo.with.dots"]) assert.ok(!kept.includes(fragment), fragment);
  assert.equal(reviewerConfig('model = "m"\r\n[projects."/r"]\r\ntrust_level = "trusted"\r\n'), 'model = "m"\n');
});

test("channel reviews discard inherited permission policies while retaining selected model settings", () => {
  const config = [
    'model = "gpt-6-astra"', 'model_reasoning_effort = "xhigh"',
    'sandbox_mode = "danger-full-access"', 'default_permissions = "custom"',
    'permissions.custom.network.enabled = true',
    '[permissions.herdr_review]', 'extends = ":workspace"',
    '[permissions.herdr_review.filesystem]', '"/" = "write"',
    '[sandbox_workspace_write]', 'network_access = true', 'writable_roots = ["/"]',
    '[profiles.work]', 'model = "gpt-6-sol"', 'sandbox_mode = "read-only"',
    '[mcp_servers.mail]', 'command = "mail"', '',
  ].join('\n');
  assert.match(reviewerConfig(config), /danger-full-access/);
  const filtered = reviewerConfig(config, { orchestrationChannel: true });
  assert.deepEqual(filtered.split("\n").filter(Boolean), [
    'model = "gpt-6-astra"', 'model_reasoning_effort = "xhigh"',
    '[profiles.work]', 'model = "gpt-6-sol"', '[mcp_servers.mail]', 'command = "mail"',
  ]);
});

test("MCP servers are disabled by name, and names a dotted key cannot address fail closed", () => {
  assert.deepEqual(mcpOverrides(["mail", "a-b_1", "mail"]), ["-c", "a-b_1.enabled=false".replace(/^/, "mcp_servers."), "-c", "mcp_servers.mail.enabled=false"]);
  assert.deepEqual(mcpOverrides([]), []);
  assert.throws(() => mcpOverrides(["ok", "dotted.name", "with space"]), /Codex isolation incomplete: MCP servers whose names cannot be disabled: dotted\.name, with space/);
  assert.deepEqual(pinnedOverrides(["exec", "--json", "-c", "notify=[]", "--cd", "/r", "-c", "a=1", "-"]), ["-c", "notify=[]", "-c", "a=1"]);
});

test("isolation fails closed when Codex lists skills in an unrecognized format", async (t) => {
  const f = await adapterFixture(t);
  const odd = fakeProvider(f.scratch, "odd-format-codex.mjs", { skillEntryFormat: "bare" });
  let failure;
  await assert.rejects(runCodexReview(f.parse(), { codexBin: odd }), (error) => { failure = error; return true; });
  assert.match(failure.message, /unrecognized format and they cannot be disabled/);
  assert.equal(failureResult(failure).retryable, false);
  assert.ok(!existsSync(f.capturePath), "the provider never started");
  // Absolute file references are recognized and disabled like rooted ones.
  const absolute = fakeProvider(f.scratch, "absolute-format-codex.mjs", { skillEntryFormat: "absolute" });
  await runCodexReview(f.parse(), { codexBin: absolute });
  const skills = f.captured().argv.find((arg) => arg.startsWith("skills.config="));
  for (const file of [f.repoSkill, f.deepSkill, f.codexSkill, f.userSkill]) assert.ok(skills.includes(`{path=${JSON.stringify(file)},enabled=false}`), file);
});

test("isolation fails closed when Codex still lists ambient skills or instructions", async (t) => {
  const f = await adapterFixture(t);
  const stubborn = fakeProvider(f.scratch, "stubborn-codex.mjs", { ignoreSkillsConfig: true });
  let failure;
  await assert.rejects(runCodexReview(f.parse(), { codexBin: stubborn }), (error) => { failure = error; return true; });
  assert.match(failure.message, /Codex isolation incomplete: Codex still lists skills outside the private home/);
  assert.ok(failure.message.includes(f.codexSkill) && failure.message.includes(f.deepSkill), failure.message);
  assert.equal(failureResult(failure).retryable, false);
  const documented = fakeProvider(f.scratch, "documented-codex.mjs", { keepDocs: true });
  await assert.rejects(runCodexReview(f.parse(), { codexBin: documented }), /AGENTS\.md instructions still load/);
  const serving = fakeProvider(f.scratch, "serving-codex.mjs", { ignoreMcpOverrides: true });
  await assert.rejects(runCodexReview(f.parse(), { codexBin: serving }), (error) => { failure = error; return /MCP servers are still enabled: probe_mail/.test(error.message); });
  assert.equal(failureResult(failure).retryable, false);
  assert.ok(!existsSync(f.capturePath), "the provider never started");
});

test("direct Codex rejects nonregular and oversized configuration before provider execution", async t => {
  const f = await adapterFixture(t);
  const file = path.join(f.sourceHome, "config.toml");
  rmSync(file);
  execFileSync("mkfifo", [file]);
  // Keep the test runner interruptible if a regression introduces a blocking read.
  const cli = fileURLToPath(new URL("../skills/panel-review/scripts/codex-review.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [cli, "--cwd", f.repo, "--scope", "working-tree",
    "--expected-fingerprint", f.parse().expectedFingerprint, "--timeout-ms", "5000"], {
    env: { ...process.env, JIG_CODEX_BIN: path.join(f.scratch, "unreached") }, encoding: "utf8", timeout: 10000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /regular file/);
  rmSync(file);
  writeFileSync(file, Buffer.alloc(4 * 1024 * 1024 + 1));
  await assert.rejects(runCodexReview(f.parse(), { codexBin: path.join(f.scratch, "unreached") }), error => {
    assert.match(error.message, /exceeds 4 MiB/);
    assert.equal(failureResult(error).retryable, false);
    assert.equal(error.execution, undefined);
    return true;
  });
});

test("a selected home without file-based credentials is a permanent failure", async (t) => {
  const f = await adapterFixture(t);
  rmSync(path.join(f.sourceHome, "auth.json"));
  const fakeCodex = fakeProvider(f.scratch, "unreached-codex.mjs");
  let failure;
  await assert.rejects(runCodexReview(f.parse(), { codexBin: fakeCodex }), (error) => { failure = error; return true; });
  assert.match(failure.message, /the selected Codex home has no auth\.json/);
  assert.ok(!failure.message.includes(f.sourceHome), "the diagnostic names no home path");
  assert.ok(failure.providerError.includes(MISSING_CREDENTIALS));
  assert.equal(failureResult(failure).retryable, false);
});

test("under a launcher the shim passes inspection through and isolates only exec", async (t) => {
  const f = await adapterFixture(t);
  // Environment API keys would take precedence over the selected home's credentials.
  withEnvironment(t, Object.fromEntries(API_KEY_VARIABLES.map((name) => [name, `other-${name}`])));
  assert.ok(API_KEY_VARIABLES.includes("CODEX_ACCESS_TOKEN"), "Jig refuses automatic selection while an access token is inherited");
  const fakeCodex = fakeProvider(f.scratch, "launched-codex.mjs");
  withEnvironment(t, { FIXTURE_PROVIDER_SECRET: "unselected-provider-credential" });
  writeFileSync(path.join(f.sourceHome, "config.toml"), 'model_provider="custom"\n[model_providers.custom]\nenv_key="FIXTURE_PROVIDER_SECRET"\n');
  const inspection = path.join(f.scratch, "inspection.json");
  const fakeJig = path.join(f.scratch, "fake-jig.mjs");
  // Jig selects a different home than the inherited CODEX_HOME; its
  // configuration is only known once Jig starts the shim.
  const selectedHome = path.join(f.scratch, "selected-codex-home");
  mkdirSync(selectedHome);
  writeFileSync(path.join(selectedHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "selected-key" }));
  writeFileSync(path.join(selectedHome, "config.toml"), 'model = "selected-model"\n[mcp_servers.selected_only]\ncommand = "selected-server"\n');
  // Like Jig: inspect usage with the configured executable, then launch it with
  // CODEX_HOME set to the selected home and the forwarded arguments.
  writeFileSync(fakeJig, [
    "#!/usr/bin/env node",
    'import { spawnSync } from "node:child_process";',
    'import { writeFileSync } from "node:fs";',
    "const argv = process.argv.slice(2);",
    "const forwarded = argv.slice(argv.indexOf('--') + 1);",
    `const env = { ...process.env, CODEX_HOME: ${JSON.stringify(selectedHome)} };`,
    "spawnSync(process.env.JIG_CODEX_BIN, ['app-server'], { env, stdio: ['ignore', 'ignore', 'inherit'], input: undefined });",
    "const result = spawnSync(process.env.JIG_CODEX_BIN, forwarded, { env, stdio: 'inherit' });",
    "process.exit(result.status ?? 1);",
    "",
  ].join("\n"));
  chmodSync(fakeJig, 0o755);
  const report = await runCodexReview(f.parse(["--launcher", "auto"]), { codexBin: fakeCodex, jigBin: fakeJig });
  assert.match(report, /^No actionable findings from Codex\./m);
  assert.match(report, /Evidence coverage: reviewer-attested/);
  const inspected = JSON.parse(readFileSync(inspection, "utf8"));
  assert.deepEqual(inspected.argv, ["app-server"]);
  assert.equal(inspected.home.path, selectedHome, "inspection keeps the selected home");
  assert.ok(!Object.values(inspected.env).includes("unselected-provider-credential"));
  const launched = f.captured();
  assert.equal(launched.argv[0], "exec");
  assert.ok(launched.argv.includes("--json"));
  for (const name of API_KEY_VARIABLES) {
    assert.equal(inspected.env[name], undefined, `${name} must not reach Jig's inspection`);
    assert.equal(launched.env[name], undefined, `${name} must not override the selected home`);
  }
  assert.notEqual(launched.home.path, selectedHome);
  assert.ok(launched.home.entries.includes("auth.json"));
  assert.ok(!launched.home.entries.includes("AGENTS.md"));
  assert.equal(launched.home.authLink, path.join(selectedHome, "auth.json"));
  // Configuration and MCP isolation follow the home Jig selected, not the inherited one.
  assert.match(launched.home.config, /^model = "selected-model"$/m);
  assert.ok(launched.argv.includes("mcp_servers.selected_only.enabled=false"));
  assert.ok(!launched.argv.includes("mcp_servers.probe_mail.enabled=false"));
});

const codexCli = spawnSync("codex", ["--version"], { encoding: "utf8" }).status === 0;
test("the installed Codex CLI loads the selected configuration without ambient instructions, skills, or MCP servers", { skip: codexCli ? false : "codex CLI not installed" }, async (t) => {
  const f = await adapterFixture(t);
  // The selected home trusts the reviewed repository, which carries its own Codex
  // configuration, and adds an MCP server and developer instructions.
  const repo = realpathSync(f.repo);
  writeFileSync(path.join(repo, ".codex", "config.toml"), '[mcp_servers.repo_probe]\ncommand = "repo-probe-server"\n');
  writeFileSync(path.join(f.sourceHome, "config.toml"), [
    // Use Codex's default model: an unknown dummy model omits its general
    // instructions, which can mention skill headings before the real list.
    'developer_instructions = "PROBE_CONFIG_INSTRUCTIONS"', "[mcp_servers.probe_mail]", 'command = "probe-mail-server"',
    `[projects.${JSON.stringify(repo)}]`, 'trust_level = "trusted"', "",
  ].join("\n"));
  const privateHome = path.join(f.scratch, "private-home"); mkdirSync(privateHome, { mode: 0o700 });
  prepareHome(f.sourceHome, privateHome);
  const pinned = pinnedOverrides(buildCodexArgs({}, { repoRoot: repo }, path.join(f.scratch, "unused.txt")));
  const context = { cwd: repo, privateHome, deadlineAt: Date.now() + 120_000, signal: null, environment: { ...process.env, HOME: f.userHome } };
  const markers = ["PROBE_REPO_AGENTS", "PROBE_REPO_SKILL", "PROBE_DEEP_SKILL", "PROBE_CODEX_SKILL", "PROBE_USER_SKILL", "PROBE_CONFIG_INSTRUCTIONS"];
  const ambient = await renderPrompt("codex", { ...context, overrides: [] });
  const leaked = markers.filter((marker) => ambient.includes(marker));
  for (const marker of ["PROBE_REPO_AGENTS", "PROBE_REPO_SKILL", "PROBE_USER_SKILL", "PROBE_CONFIG_INSTRUCTIONS"]) assert.ok(leaked.includes(marker), `baseline leaks: ${leaked.join(", ")}`);
  const overrides = await isolate("codex", { ...context, overrides: pinned });
  const isolated = await renderPrompt("codex", { ...context, overrides: [...pinned, ...overrides] });
  for (const marker of markers) assert.ok(!isolated.includes(marker), `${marker} leaked`);
  assert.deepEqual(ambientSkills(isolated, privateHome), []);
  assert.equal(instructionsLoaded(isolated), false);
  assert.ok(!ambient.includes("PROBE_HOME_AGENTS") && !ambient.includes("PROBE_HOME_SKILL"), "the private home never exposes the selected home's instructions or skills");
  // The home's own server is disabled; without trust the repository's server never loads.
  const servers = await mcpServers("codex", { ...context, overrides: [...pinned, ...overrides] });
  assert.deepEqual(servers.map((server) => [server.name, server.enabled]), [["probe_mail", false]]);
  const unfiltered = path.join(f.scratch, "unfiltered-home"); mkdirSync(unfiltered, { mode: 0o700 });
  writeFileSync(path.join(unfiltered, "config.toml"), readFileSync(path.join(f.sourceHome, "config.toml")));
  const trusted = await mcpServers("codex", { ...context, privateHome: unfiltered, overrides: pinned });
  assert.ok(trusted.some((server) => server.name === "repo_probe"), "with project trust Codex would load the repository's configuration");
});

test("a relative CODEX_HOME is resolved against the launch directory before linking credentials", async (t) => {
  const f = await adapterFixture(t);
  // Codex resolves a relative CODEX_HOME against its working directory, which is the reviewed repository.
  const relativeHome = path.join(f.repo, ".codex-relative-home");
  mkdirSync(relativeHome);
  writeFileSync(path.join(relativeHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "relative-key" }));
  withEnvironment(t, { CODEX_HOME: ".codex-relative-home" });
  const expectedFingerprint = await workingTreeFingerprint(f.repo);
  const options = { ...f.parse(), expectedFingerprint };
  const fakeCodex = fakeProvider(f.scratch, "relative-codex.mjs");
  await runCodexReview(options, { codexBin: fakeCodex });
  const captured = f.captured();
  assert.equal(captured.home.authLink, path.join(realpathSync(relativeHome), "auth.json"));
  assert.equal(captured.home.authResolves, true, "the private home's credential link must resolve");
  rmSync(relativeHome, { recursive: true, force: true });
  withEnvironment(t, { CODEX_HOME: "missing-relative-home" });
  const missing = { ...f.parse(), expectedFingerprint: await workingTreeFingerprint(f.repo) };
  await assert.rejects(runCodexReview(missing, { codexBin: fakeCodex }), /the selected Codex home has no auth\.json/);
});

test("an oversized final event cannot turn transcript into a startup diagnostic", async (t) => {
  const f = await adapterFixture(t);
  // One event larger than the retained tail displaces every parseable line.
  const huge = JSON.stringify({ type: "item.completed", item: { type: "command_execution", aggregated_output: "x".repeat(3 * 1024 * 1024) + " quota exceeded" } });
  const noisy = fakeProvider(f.scratch, "oversized-codex.mjs", { exitCode: 1, stdout: JSON.stringify({ type: "thread.started" }) + "\n" + huge + "\n", stderr: "quota exceeded ENOENT\n" });
  let failure;
  await assert.rejects(runCodexReview(f.parse(), { codexBin: noisy }), (error) => { failure = error; return true; });
  assert.equal(failure.providerError, "", failure.message);
  assert.equal(failureResult(failure).retryable, undefined, "transcript text must not disable the provider");
  // The explicit flag overrides an unparseable tail; without it the tail decides.
  const tail = Buffer.from("not json at all");
  assert.equal(classifyFailure(Object.assign(new Error("codex exited with 1: quota exceeded"), { stderr: "quota exceeded" }), tail, true).providerError, "");
  assert.equal(classifyFailure(Object.assign(new Error("codex exited with 1: quota exceeded"), { stderr: "quota exceeded" }), tail).providerError, "quota exceeded");
});

test("with a transcript the adapter keeps Codex's whole event stream, on success and on failure", async (t) => {
  const f = await adapterFixture(t);
  const transcriptPath = path.join(f.scratch, "transcript.jsonl"), metaPath = path.join(f.scratch, "transcript.meta.json");
  const events = [
    { type: "thread.started", thread_id: "t1" },
    { type: "item.completed", item: { type: "command_execution", command: "rg value", aggregated_output: "example.js:2:  return 3;\n", exit_code: 0 } },
    { type: "turn.completed" },
  ].map((event) => JSON.stringify(event)).join("\n") + "\n";
  await runCodexReview({ ...f.parse(), transcriptPath }, { codexBin: fakeProvider(f.scratch, "recorded-codex.mjs", { stdout: events }) });
  assert.equal(readFileSync(transcriptPath, "utf8"), events, "every command and its output is on record");
  assert.deepEqual(JSON.parse(readFileSync(metaPath, "utf8")),
    { provider: "codex", kind: "event-stream", bytes: events.length, retainedBytes: events.length, truncated: false });
  assert.equal(f.captured().env.JIG_REVIEW_TRANSCRIPT, undefined);

  const failing = events + JSON.stringify({ type: "error", message: "stream disconnected" }) + "\n";
  await assert.rejects(runCodexReview({ ...f.parse(), transcriptPath },
    { codexBin: fakeProvider(f.scratch, "failing-codex.mjs", { exitCode: 1, stdout: failing }) }), /stream disconnected/);
  assert.equal(readFileSync(transcriptPath, "utf8"), failing);
  assert.equal(JSON.parse(readFileSync(metaPath, "utf8")).retainedBytes, failing.length);

  // The standalone adapter, given no location, writes nothing.
  rmSync(transcriptPath); rmSync(metaPath);
  await runCodexReview(f.parse(), { codexBin: fakeProvider(f.scratch, "plain-codex.mjs", { stdout: events }) });
  assert.equal(existsSync(transcriptPath), false);
});
