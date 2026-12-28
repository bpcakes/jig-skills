import "./fixtures/no-session-marker.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const installer = path.join(repo, "scripts/install.sh");
function legacyReviewOnly(destination) {
  mkdirSync(destination, { recursive: true });
  cpSync(path.join(repo, "plugins/jig-review/skills/panel-review"), path.join(destination, "panel-review"), { recursive: true });
}

function fixture(t) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "jig-install-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const destination = path.join(directory, "skills with spaces");
  const env = { ...process.env };
  return {
    destination, env,
    install: (...args) => spawnSync("sh", [installer, "codex", "--dest", destination, ...args], {
      cwd: directory,
      encoding: "utf8",
      env,
    }),
  };
}

function assertInstalledParser(destination) {
  const result = JSON.parse(execFileSync(process.execPath, [
    path.join(destination, "review-fix-loop/scripts/loop-options.mjs"),
    "--all-reviewers", "--review-policy", "strict", "--max-rounds", "1", "--fix-mode", "comprehensive",
  ], { encoding: "utf8" }));
  assert.deepEqual(result.review.reviewers, ["claude", "codex", "cursor", "antigravity"]);
  assert.equal(result.reviewPolicy, "strict");
  assert.equal(result.maxRounds, 1);
  assert.equal(result.fixMode, "comprehensive");
  assert.equal(result.commitMode, "per-round");
}

test("fresh direct installation includes a usable review dependency", (t) => {
  const { destination, install } = fixture(t);
  const result = install("review-fix-loop");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Required dependency: panel-review/);
  assertInstalledParser(destination);
});

test("standalone panel review installs both usable workflow entrypoints", t => {
  const { destination, install } = fixture(t);
  const result = install("panel-review");
  assert.equal(result.status, 0, result.stderr); assertInstalledParser(destination);
  const project = path.join(path.dirname(destination), "project"); mkdirSync(project);
  execFileSync("git", ["init", "-q", project]);
  const plan = spawnSync(process.execPath, [path.join(destination, "review-fix-loop/scripts/review-fix-loop.mjs"), "plan-validation", "--cwd", project], { encoding: "utf8" });
  assert.equal(plan.status, 0, plan.stderr); assert.ok(JSON.parse(plan.stdout));
});

for (const selected of ["review-fix-loop", "panel-review"]) {
  for (const existing of ["review-fix-loop", "panel-review"]) {
    for (const differing of [false, true]) test(`partial pair: select ${selected}, existing ${existing}, differing=${differing}`, t => {
      const { destination, install } = fixture(t);
      mkdirSync(destination, { recursive: true });
      cpSync(path.join(repo, "plugins/jig-review/skills", existing), path.join(destination, existing), { recursive: true });
      const marker = path.join(destination, existing, "custom.txt");
      if (differing) writeFileSync(marker, "preserve customized skill\n");
      const result = install(selected);
      assert.equal(result.status, differing ? 1 : 0, result.stderr);
      if (differing) {
        assert.match(result.stderr, /No skills were changed/);
        assert.deepEqual(readdirSync(destination), [existing]);
        assert.equal(readFileSync(marker, "utf8"), "preserve customized skill\n");
        const forced = install("--force", selected);
        assert.equal(forced.status, selected === existing ? 0 : 1, forced.stderr);
        if (forced.status !== 0) assert.deepEqual(readdirSync(destination), [existing]);
        assert.equal(install("--force", "review-fix-loop", "panel-review").status, 0);
      }
      assertInstalledParser(destination);
    });
  }
}

test("automatic loop dependencies are never overwritten by force on panel review", t => {
  const { destination, install } = fixture(t);
  assert.equal(install("panel-review").status, 0);
  const marker = path.join(destination, "review-fix-loop/custom.txt"); writeFileSync(marker, "keep\n");
  for (const args of [["panel-review"], ["--force", "panel-review"]]) {
    const result = install(...args); assert.equal(result.status, 1); assert.match(result.stderr, /No skills were changed/);
    assert.equal(readFileSync(marker, "utf8"), "keep\n");
  }
  assert.equal(install("--force", "panel-review", "review-fix-loop").status, 0);
  assert.equal(existsSync(marker), false);
});

test("differing dependencies fail before modifying either skill", async (t) => {
  for (const args of [
    ["review-fix-loop"],
    ["--force", "review-fix-loop"],
    ["panel-review", "review-fix-loop"],
  ]) {
    await t.test(args.join(" "), (t) => {
      const { destination, install } = fixture(t);
      const dependency = path.join(destination, "panel-review");
      const loop = path.join(destination, "review-fix-loop");
      mkdirSync(dependency, { recursive: true });
      mkdirSync(loop);
      writeFileSync(path.join(dependency, "local.md"), "older customized dependency\n");
      writeFileSync(path.join(loop, "local.md"), "existing loop\n");
      const result = install(...args);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /differs from this checkout/);
      assert.match(result.stderr, /No skills were changed/);
      assert.equal(readFileSync(path.join(dependency, "local.md"), "utf8"), "older customized dependency\n");
      assert.equal(readFileSync(path.join(loop, "local.md"), "utf8"), "existing loop\n");
      assert.equal(existsSync(path.join(loop, "SKILL.md")), false);
    });
  }
});

test("a matching automatic dependency survives --force on the selected loop", (t) => {
  const { destination, install } = fixture(t);
  assert.equal(install("review-fix-loop").status, 0);
  const dependency = path.join(destination, "panel-review");
  const identity = statSync(dependency);
  writeFileSync(path.join(destination, "review-fix-loop/local.md"), "replace selected loop\n");
  const result = install("--force", "review-fix-loop");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Keeping matching dependency/);
  assert.equal(statSync(dependency).ino, identity.ino);
  assert.equal(statSync(dependency).ctimeMs, identity.ctimeMs);
  assert.equal(existsSync(path.join(destination, "review-fix-loop/local.md")), false);
  assertInstalledParser(destination);
});

test("explicit --force replacement updates both selected skills", (t) => {
  const { destination, install } = fixture(t);
  assert.equal(install("review-fix-loop").status, 0);
  const customized = path.join(destination, "panel-review/local.md");
  writeFileSync(customized, "custom copy\n");
  const result = install("--force", "review-fix-loop", "panel-review");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(customized), false);
  assertInstalledParser(destination);
});

test("a differing dependency cannot leave a newly installed loop behind", (t) => {
  const { destination, install } = fixture(t);
  legacyReviewOnly(destination);
  writeFileSync(path.join(destination, "panel-review/scripts/review-options.mjs"), "throw new Error('old parser');\n");
  const result = install("review-fix-loop");
  assert.equal(result.status, 1);
  assert.equal(existsSync(path.join(destination, "review-fix-loop")), false);
});

test("all-skills installs include the review pair and catalog skills for both hosts", (t) => {
  const { destination, install, env } = fixture(t);
  const codex = install();
  assert.equal(codex.status, 0, codex.stderr);
  assertInstalledParser(destination);
  const claudeDestination = path.join(destination, "claude-skills");
  const claude = spawnSync("sh", [installer, "claude", "--dest", claudeDestination], { encoding: "utf8", env });
  assert.equal(claude.status, 0, claude.stderr);
  assertInstalledParser(claudeDestination);
  for (const relative of ["panel-review/references/claude-code-host.md", "rust-error-handling-review/SKILL.md"]) {
    assert.equal(existsSync(path.join(claudeDestination, relative)), true, relative);
  }
  // Selecting either review entrypoint for Claude installs the pair.
  const loopDestination = path.join(destination, "claude-loop");
  const loop = spawnSync("sh", [installer, "claude", "--dest", loopDestination, "review-fix-loop"], { encoding: "utf8", env });
  assert.equal(loop.status, 0, loop.stderr);
  assertInstalledParser(loopDestination);
});

test("explicit destination provisions only the selected Codex destination", t => {
  const { destination, env } = fixture(t);
  const siblingHome = path.join(path.dirname(destination), "other codex home");
  const result = spawnSync("sh", [installer, "codex", "--dest", destination, "review-fix-loop"], {
    encoding: "utf8", env: { ...env, CODEX_HOME: siblingHome },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(siblingHome), false);
  assertInstalledParser(destination);
});

test("Codex default destination follows the selected CODEX_HOME", t => {
  const { destination, env } = fixture(t);
  const profileHome = path.join(path.dirname(destination), "selected codex home");
  const result = spawnSync("sh", [installer, "codex", "review-fix-loop"], {
    encoding: "utf8", env: { ...env, CODEX_HOME: profileHome },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(destination), false);
  assertInstalledParser(path.join(profileHome, "skills"));
});

test("Claude default destination follows CLAUDE_CONFIG_DIR, then the legacy CLAUDE_HOME", t => {
  const { destination, env } = fixture(t);
  const profile = path.join(path.dirname(destination), "selected claude profile");
  const legacy = path.join(path.dirname(destination), "legacy claude home");
  const selected = spawnSync("sh", [installer, "claude", "review-fix-loop"], {
    encoding: "utf8", env: { ...env, CLAUDE_CONFIG_DIR: profile, CLAUDE_HOME: legacy },
  });
  assert.equal(selected.status, 0, selected.stderr);
  assert.equal(existsSync(legacy), false);
  assertInstalledParser(path.join(profile, "skills"));
  // Never fall through to the developer's real profile.
  const legacyEnv = { ...env, CLAUDE_HOME: legacy };
  delete legacyEnv.CLAUDE_CONFIG_DIR;
  const fallback = spawnSync("sh", [installer, "claude", "rust-simplify"], { encoding: "utf8", env: legacyEnv });
  assert.equal(fallback.status, 0, fallback.stderr);
  assert.equal(existsSync(path.join(legacy, "skills/rust-simplify/SKILL.md")), true);
});

test("all-skills installs skip an incompatible loop and preserve existing copies", async (t) => {
  for (const existingLoop of [false, true]) {
    await t.test(existingLoop ? "existing loop" : "new loop", (t) => {
      const { destination, install } = fixture(t);
      legacyReviewOnly(destination);
      const oldParser = "export function parseArgs() { return { reviewers: ['claude', 'codex'] }; }\n";
      const dependencyParser = path.join(destination, "panel-review/scripts/review-options.mjs");
      writeFileSync(dependencyParser, oldParser);
      const loop = path.join(destination, "review-fix-loop");
      if (existingLoop) {
        mkdirSync(loop);
        writeFileSync(path.join(loop, "SKILL.md"), "existing customized loop\n");
      }
      const existingSkill = path.join(destination, "rust-error-handling-review");
      mkdirSync(existingSkill);
      writeFileSync(path.join(existingSkill, "SKILL.md"), "existing customized skill\n");

      const result = install();

      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stderr, /Skipping review-fix-loop:.*panel-review/);
      assert.equal(readFileSync(dependencyParser, "utf8"), oldParser);
      assert.equal(readFileSync(path.join(existingSkill, "SKILL.md"), "utf8"), "existing customized skill\n");
      if (existingLoop) {
        assert.equal(readFileSync(path.join(loop, "SKILL.md"), "utf8"), "existing customized loop\n");
        assert.equal(existsSync(path.join(loop, "scripts")), false);
      } else {
        assert.equal(existsSync(loop), false);
      }
      assert.equal(
        readFileSync(path.join(destination, "rust-architecture-review/SKILL.md"), "utf8"),
        readFileSync(path.join(repo, "plugins/jig-rust/skills/rust-architecture-review/SKILL.md"), "utf8"),
      );
    });
  }
});

test("all-skills --force replaces a differing dependency and installs a usable loop", (t) => {
  const { destination, install } = fixture(t);
  assert.equal(install("panel-review").status, 0);
  const customized = path.join(destination, "panel-review/local.md");
  writeFileSync(customized, "custom copy\n");
  const result = install("--force");
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /Skipping review-fix-loop/);
  assert.equal(existsSync(customized), false);
  assertInstalledParser(destination);
});

test("destination option rejects missing values before installation", () => {
  for (const args of [["--dest"], ["--dest", "--force"]]) {
    const result = spawnSync("sh", [installer, "codex", ...args], { encoding: "utf8" });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Missing directory for --dest/);
  }
});

test("invalid or unknown selected targets fail before any copying", t => {
  const { destination, install } = fixture(t);
  for (const target of ["../skills", "unknown-skill"]) {
    const result = install("rust-simplify", target);
    assert.equal(result.status, 1);
    assert.equal(existsSync(destination), false);
  }
});

test("Antigravity installation defaults to ~/.gemini/config/skills and installs the review pair and catalog", t => {
  const { destination, env } = fixture(t);
  const fakeHome = path.join(path.dirname(destination), "antigravity-home");
  mkdirSync(fakeHome);
  const baseEnv = { ...env, HOME: fakeHome };
  delete baseEnv.ANTIGRAVITY_CONFIG_DIR;

  const pair = spawnSync("sh", [installer, "antigravity", "panel-review"], { encoding: "utf8", env: baseEnv });
  assert.equal(pair.status, 0, pair.stderr);
  const defaultDest = path.join(fakeHome, ".gemini/config/skills");
  assert.equal(existsSync(path.join(defaultDest, "panel-review/references/antigravity-host.md")), true);
  assert.equal(existsSync(path.join(defaultDest, "review-fix-loop/SKILL.md")), true);
  assertInstalledParser(defaultDest);

  const customConfig = path.join(path.dirname(destination), "custom-antigravity-config");
  const all = spawnSync("sh", [installer, "antigravity"], { encoding: "utf8", env: { ...baseEnv, ANTIGRAVITY_CONFIG_DIR: customConfig } });
  assert.equal(all.status, 0, all.stderr);
  const customDest = path.join(customConfig, "skills");
  assertInstalledParser(customDest);
  assert.equal(existsSync(path.join(customDest, "rust-error-handling-review/SKILL.md")), true);
});
