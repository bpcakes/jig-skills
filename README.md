# jig-skills

Focused skills for implementation planning, code review, and refactoring in Codex and Claude Code. Each skill supplies an agent with a workflow, evidence standards, and an output format; some include optional scanners.

Use them to investigate a specific concern in Rust, Ruby and Rails, Swift, or TypeScript/React, or to review changes with multiple models. The catalog identifies which skills report findings, produce plans, or change files.

[Quick start](#quick-start) · [Choose a skill](#choose-a-skill) · [Catalog](#plugins) · [Installation](#installation) · [Requirements](#requirements) · [Examples](#scope-and-examples) · [Troubleshooting and updates](#troubleshooting-and-updates) · [Contributing](CONTRIBUTING.md)

## Quick Start

For Codex, install the Rust plugin from this marketplace:

```sh
codex plugin marketplace add bpcakes/jig-skills
codex plugin add jig-rust@jig-skills
```

Open a Rust project with staged or unstaged changes in a new Codex session:

```sh
cd /path/to/your/rust-project
codex
```

Enter this in the Codex composer, not your shell:

```text
$jig-rust:rust-error-handling-review Review my current working changes. Report findings with file locations; do not edit code.
```

Expect findings about error handling, with source locations and explanations, or an explicit statement that no issues were found. If the scope has no changes, choose a branch comparison or named files using the [scope examples](#scope-and-examples).

This example uses your Codex session without a second reviewer CLI. The commands were checked with Codex CLI 0.153.4; if your version lacks the plugin commands, use [direct skill copy](#direct-skill-copy). For Claude Code, [install from the same marketplace](#install-with-claude-code) instead.

## Choose a Skill

| What you want | Start with | Default result |
|---|---|---|
| Create or audit an implementation plan | [planning-workflow](plugins/jig-planning/skills/planning-workflow/SKILL.md) | Evidence-backed plan or plan audit |
| Trim scope or simplify an existing epic or plan | [scope-drill-workflow](plugins/jig-planning/skills/scope-drill-workflow/SKILL.md) | Scope recommendations; applies approved changes when requested |
| Deliver a task batch across Herdr machines | [herdr-orchestrate](plugins/jig-orchestration/skills/herdr-orchestrate/SKILL.md) | Scoped task delivery through PRs, review, and acceptance |
| Simplify code now | Language-specific `simplify` skills in [Rust](#jig-rust), [Swift](#jig-swift), or [TypeScript](#jig-typescript) | Code changes |
| Get a behavior-preserving refactoring plan | Fowler refactoring in [Rust](#jig-rust) or [Ruby/Rails](#jig-ruby) | Prioritized plan |
| Assess Rust module boundaries and ownership | [rust-architecture-review](plugins/jig-rust/skills/rust-architecture-review/SKILL.md) | Findings |
| Find consumers coupled to hidden implementation details | Abstraction police in [Rust](#jig-rust) or [TypeScript/React](#jig-typescript) | Findings |
| Decide whether similar implementations should be merged | Dup unifier in [Rust](#jig-rust) or [TypeScript/React](#jig-typescript) | Consolidation recommendations |
| Check a specific correctness or testing concern | Focused reviews in [Rust](#jig-rust) or [TypeScript/React](#jig-typescript) | Findings |
| Get independent reviews of the same diff | [panel-review](plugins/jig-review/skills/panel-review/SKILL.md) | Combined findings and coverage notes |
| Review, fix, test, and re-review working changes | [review-fix-loop](plugins/jig-review/skills/review-fix-loop/SKILL.md) | Reviewed commit series and convergence report |

## Plugins

The seven plugins contain 28 task skills. Click a skill name for its full workflow and supporting resources. “Findings” and “recommendations” mean analysis by default; “code changes” means the skill implements edits. Plan and audit outputs may be written to files when requested.

Automatic discovery matches skills to your task. It does not authorize extra reviews or edits whenever code changes. Specialist review, architecture, refactoring, abstraction, duplication, query-analysis, and panel-review skills are explicit-only in both hosts (`allow_implicit_invocation: false` in `agents/openai.yaml` for Codex, `disable-model-invocation: true` in `SKILL.md` for Claude Code); invoke the named skill when you want one. General-purpose editing skills and review-fix-loop remain discoverable. Review findings require a concrete consequence and consideration of existing safeguards; syntax and scanner scores are investigation leads. See the [behavioral evaluations](docs/skill-evaluations.md) for how these boundaries are tested through Codex.

For marketplace installs, invoke `$plugin:skill` in Codex or `/plugin:skill` in Claude Code, followed by your request. For example: `$jig-rust:rust-simplify Simplify my current working changes.` or `/jig-rust:rust-simplify Simplify my current working changes.` Direct-copy installs use the [host-specific names](#direct-skill-copy) below.

[Planning](#jig-planning) · [Orchestration](#jig-orchestration) · [Rust](#jig-rust) · [Ruby/Rails](#jig-ruby) · [Swift](#jig-swift) · [TypeScript/React](#jig-typescript) · [Multi-model review](#jig-review)

### Jig Planning

Plugin: `jig-planning` · [Browse files](plugins/jig-planning)

| Skill | Use it for | Default result |
|---|---|---|
| [planning-workflow](plugins/jig-planning/skills/planning-workflow/SKILL.md) | Creates or audits implementation plans for complex changes, grounded in repository evidence. Uses the simplest sufficient design and scales tasks, review, verification, and recovery to risk. | Implementation plan or plan audit |
| [scope-drill-workflow](plugins/jig-planning/skills/scope-drill-workflow/SKILL.md) | Audits an existing Beads epic or implementation plan through a focused interview, proposing Keep/Simplify/Defer/Remove decisions. | Scope recommendations; tracker changes only after approval |

Light plans need only objective, scope, tasks, and focused verification. Structured task graphs and independent reviews are conditional; small local fixes and work with an executable plan do not trigger extra planning. The bundled Python validator checks canonical task structure and dependencies, not design correctness.

### Jig Orchestration

Plugin: `jig-orchestration` · [Browse files](plugins/jig-orchestration)

| Skill | Use it for | Default result |
|---|---|---|
| [herdr-orchestrate](plugins/jig-orchestration/skills/herdr-orchestrate/SKILL.md) | Coordinates a named task set or epic across registered Herdr machines, with Beads Rust or Beadroll claims, isolated worktrees, GitHub PRs, review, and acceptance. | Delivery state and evidence; actions stay within recorded authority |

The coordinator runs in Codex or Claude Code inside a genuine Herdr session. Each machine and agent profile needs the skills and authenticated tools for its assigned roles; SSH does not share the coordinator's installation. Review drivers in either host require the matching `jig-review` pair and its [host requirements](#requirements). The coordinator owns one authoritative state location. See [cross-machine installation](#cross-machine-orchestration-setup) before starting a run. Startup checks installations without upgrading them, and no background supervisor starts merely because the plugin is installed.

Every run has a durable [message protocol](plugins/jig-orchestration/skills/herdr-orchestrate/references/communication.md) for coordinator and driver questions, replies, assignments and evidence. Inbox hints notify idle or done agents about unread addressed items; explicit host binding or rebinding also queues a recovery hint, even with an empty inbox. Isolation is a separate opt-in (`init --communication-mode enforced`): its backend supports one local Linux execution host, Bubblewrap, separate task clones with private Git metadata, and one gateway as the only agent route, with the trusted host owning administration and Herdr delivery. Remote SSH execution and macOS stay unconfined and cannot inherit an enforcement claim from a local probe.

### Jig Rust

Plugin: `jig-rust` · [Browse files](plugins/jig-rust)

| Skill | Use it for | Default result |
|---|---|---|
| [rust-simplify](plugins/jig-rust/skills/rust-simplify/SKILL.md) | Refines recently modified Rust code for clarity and idiomatic structure while preserving exact behavior. | Code changes |
| [fowler-rust-refactoring](plugins/jig-rust/skills/fowler-rust-refactoring/SKILL.md) | Assesses Rust code smells using Fowler's refactoring principles and produces prioritized, behavior-preserving plans. Includes a heuristic scanner. | Refactoring plan |
| [rust-source-reorg](plugins/jig-rust/skills/rust-source-reorg/SKILL.md) | Reorders Rust items, imports, and attributes without changing behavior. | Code changes |
| [rust-architecture-review](plugins/jig-rust/skills/rust-architecture-review/SKILL.md) | Reviews Rust architecture and structural design when explicitly requested, including module/crate boundaries, ownership, dependencies, and public APIs. | Findings |
| [rust-abstraction-police](plugins/jig-rust/skills/rust-abstraction-police/SKILL.md) | Finds leaky Rust abstractions with evidence of the intended boundary, exposed implementation detail, and concrete caller or compatibility consequences. Includes a source-only candidate collector. | Findings |
| [rust-dup-unifier](plugins/jig-rust/skills/rust-dup-unifier/SKILL.md) | Finds similar but divergent Rust abstractions and validates whether to unify them, extract a shared core, or keep them separate. Includes an offline candidate scanner. | Recommendations |
| [rust-async-concurrency-review](plugins/jig-rust/skills/rust-async-concurrency-review/SKILL.md) | Reviews async and concurrency correctness around Tokio tasks, cancellation, `select!`, channels, locks, blocking work, backpressure, timeouts, shutdown, and tracing. | Findings |
| [rust-security-boundary-review](plugins/jig-rust/skills/rust-security-boundary-review/SKILL.md) | Reviews Rust security boundaries around secrets, auth/authz, untrusted input reaching sensitive sinks, CORS, cookies, tokens, rate limiting, and public error leakage. | Findings |
| [sqlx-query-safety-review](plugins/jig-rust/skills/sqlx-query-safety-review/SKILL.md) | Reviews Rust database access code for SQLx compile-time checking, bind-parameter safety, dynamic SQL risk, nullability, fetch semantics, row counts, N+1 queries, and DB/API DTO boundaries. | Findings |
| [sql-transaction-consistency-review](plugins/jig-rust/skills/sql-transaction-consistency-review/SKILL.md) | Reviews SQL-backed Rust state changes for transaction boundaries, isolation assumptions, SELECT-before-INSERT races, side effects around commits, retries, and connection lifetime safety. | Findings |
| [rust-error-handling-review](plugins/jig-rust/skills/rust-error-handling-review/SKILL.md) | Audits changed error paths for swallowed errors, missing context, panic paths, error type design, resilience, async task failures, and `#[must_use]` gaps. | Findings |
| [rust-test-quality-review](plugins/jig-rust/skills/rust-test-quality-review/SKILL.md) | Checks whether tests prove changed behavior: assertion quality, edge cases, regression coverage, and property-test opportunities. | Findings |

### Jig Ruby

Plugin: `jig-ruby` · [Browse files](plugins/jig-ruby)

| Skill | Use it for | Default result |
|---|---|---|
| [fowler-ruby-rails-refactoring](plugins/jig-ruby/skills/fowler-ruby-rails-refactoring/SKILL.md) | Assesses Ruby and Rails refactoring opportunities using Fowler's principles and produces prioritized, behavior-preserving plans. Includes an offline heuristic scanner and smoke tests. | Refactoring plan |

### Jig Swift

Plugin: `jig-swift` · [Browse files](plugins/jig-swift)

| Skill | Use it for | Default result |
|---|---|---|
| [swift-simplify](plugins/jig-swift/skills/swift-simplify/SKILL.md) | Refines recently modified Swift 6 iOS code for clarity, SwiftUI/UIKit correctness, and concurrency safety while preserving exact behavior. | Code changes |

### Jig TypeScript

Plugin: `jig-typescript` · [Browse files](plugins/jig-typescript)

| Skill | Use it for | Default result |
|---|---|---|
| [typescript-simplify](plugins/jig-typescript/skills/typescript-simplify/SKILL.md) | Refines recently modified TypeScript or React code for clarity and project-standard style while preserving behavior. | Code changes |
| [typescript-type-system-review](plugins/jig-typescript/skills/typescript-type-system-review/SKILL.md) | Reviews type safety, generics, utility types, and public API shapes. Pass code directly in the prompt to review a snippet instead of a diff. | Findings |
| [typescript-react-abstraction-police](plugins/jig-typescript/skills/typescript-react-abstraction-police/SKILL.md) | Validates leaky TypeScript and React abstractions using consumer evidence and concrete consequences. Includes a source-only candidate scanner. | Findings |
| [typescript-react-dup-unifier](plugins/jig-typescript/skills/typescript-react-dup-unifier/SKILL.md) | Finds similar TypeScript and React abstractions and assesses whether to unify them, extract shared behavior, standardize a contract, or retain intentional duplicates. Includes a TypeScript AST scanner. | Recommendations |
| [react-hooks-effects-review](plugins/jig-typescript/skills/react-hooks-effects-review/SKILL.md) | Reviews React hooks, Effects, refs, custom hooks, render purity, dependency correctness, stale closures, cleanup, and state synchronization. | Findings |
| [react-state-data-flow-review](plugins/jig-typescript/skills/react-state-data-flow-review/SKILL.md) | Reviews React state ownership, derived state, reducers, context, server/client data boundaries, async state modeling, external stores, optimistic updates, and cache synchronization. | Findings |
| [react-render-performance-review](plugins/jig-typescript/skills/react-render-performance-review/SKILL.md) | Reviews React render performance, large lists, context invalidation, memoization boundaries, key stability, client bundle costs, and repeated derivations. | Findings |
| [react-test-quality-review](plugins/jig-typescript/skills/react-test-quality-review/SKILL.md) | Reviews React tests for user-visible behavior, accessible queries, interaction coverage, async assertions, mocking boundaries, snapshots, and regression confidence. | Findings |
| [react-hooks-component-api-review](plugins/jig-typescript/skills/react-hooks-component-api-review/SKILL.md) | Reviews React component and hook APIs for prop modeling, controlled/uncontrolled contracts, children typing, callback types, polymorphic components, invalid states, and reusable UI boundaries. | Findings |

### Jig Review

Plugin: `jig-review` · [Browse files](plugins/jig-review)

| Skill | Use it for | Default result |
|---|---|---|
| [panel-review](plugins/jig-review/skills/panel-review/SKILL.md) | Runs independent reviews over the same Git changes and merges their findings. Claude plus Codex is the default; Cursor and Antigravity are opt-in. | Combined findings |
| [review-fix-loop](plugins/jig-review/skills/review-fix-loop/SKILL.md) | Runs a persisted controller for ordinary review-and-fix requests, with a pinned task contract, one commit per repair round by default, local validation, and independent terminal reviews of the full fixed-base range. | Code changes and run record |

Both skills run in Codex, Claude Code, and Antigravity. In Codex, the Codex reviewer defaults to a native subagent; in Claude Code and Antigravity, every reviewer, including Codex, runs as an independent CLI process. External reviewers require authenticated CLIs and consume provider usage. Reviews report coverage limitations; Cursor workspace trust does not isolate project hooks, and Antigravity still loads the user's own global customizations. See [panel review setup](docs/panel-review.md) and [review-fix loop usage](docs/review-fix-loop.md).

## Installation

### Install With Codex

Use the [quick start](#quick-start) to register the marketplace and install a plugin. To inspect available plugins or add another one:

```sh
codex plugin list --marketplace jig-skills --available --json
codex plugin add jig-ruby@jig-skills
```

Replace `jig-ruby` with any plugin ID in the catalog. Five plugins are marked `INSTALLED_BY_DEFAULT` and may be installed during startup; `jig-ruby`, `jig-planning`, and `jig-orchestration` are available for explicit installation. You can also select the plugin in the Codex plugin UI and install or enable it there.

An SSH Git URL is an alternative marketplace source if your GitHub SSH access is configured:

```sh
codex plugin marketplace add git@github.com:bpcakes/jig-skills.git
```

### Install With Claude Code

Register the marketplace and install a plugin from inside a Claude Code session:

```text
/plugin marketplace add bpcakes/jig-skills
/plugin install jig-rust@jig-skills
```

`/plugin install` opens the plugin's details in the Discover tab; install it from there. The equivalent shell commands install without the interactive view:

```sh
claude plugin marketplace add bpcakes/jig-skills
claude plugin install jig-rust@jig-skills
```

Start a new session, then invoke a skill as `/plugin:skill` followed by your request:

```text
/jig-rust:rust-error-handling-review Review my current working changes. Report findings with file locations; do not edit code.
```

The Claude marketplace lists the same seven plugins as the Codex marketplace. Explicit-only skills appear in the `/` menu but do not trigger automatically. These commands were checked with Claude Code 2.1.296.

### Install With Antigravity

Install `jig-review` natively into Antigravity from a local clone or GitHub URL:

```sh
git clone https://github.com/bpcakes/jig-skills.git
agy plugin install ./jig-skills/plugins/jig-review
```

Start a new Antigravity session in the project you want to review, then invoke `/panel-review` (explicit-only) or `/review-fix-loop` (or ask to review and fix). Antigravity's terminal sandbox blocks network access, provider credential homes, nested sandboxes, and `.git/` writes, so external reviewer adapters and mutating controller commands request unsandboxed execution approval. Even when invoked from Antigravity App 2.0 or Antigravity IDE, running Antigravity as a reviewer (including the balanced `review-fix-loop` default) requires an installed, authenticated `agy` CLI on `PATH`.

### Direct Skill Copy

For direct installation into Codex, Claude Code, or Antigravity, clone this repository and run the installer from its root:

```sh
git clone https://github.com/bpcakes/jig-skills.git
cd jig-skills
```

Choose one host. These examples install a single review skill:

```sh
scripts/install.sh codex rust-error-handling-review
```

```sh
scripts/install.sh claude rust-error-handling-review
```

```sh
scripts/install.sh antigravity panel-review
```

Omit the skill name to install every compatible skill, or pass multiple names to select several. The installer copies each complete skill directory and skips existing destinations unless `--force` is provided.

| Host | Default destination | Invocation in the agent's composer |
|---|---|---|
| Codex | `${CODEX_HOME:-$HOME/.codex}/skills` | `$rust-error-handling-review Review my current working changes; do not edit code.` |
| Claude Code | `${CLAUDE_CONFIG_DIR:-${CLAUDE_HOME:-$HOME/.claude}}/skills` | `/rust-error-handling-review Review my current working changes; do not edit code.` |
| Antigravity | `${ANTIGRAVITY_CONFIG_DIR:-$HOME/.gemini/config}/skills` | `/panel-review --reviewers claude,codex` |

The Claude Code default follows the profile Claude Code itself selects with `CLAUDE_CONFIG_DIR`; a legacy `CLAUDE_HOME` applies only when that is unset. Antigravity installs into `~/.gemini/config/skills` rather than `~/.agents/skills` because Antigravity's terminal sandbox permits executing helper scripts from `~/.gemini/config/skills` while denying `~/.agents/skills`. Antigravity direct installation excludes `herdr-orchestrate`, which currently supports Codex and Claude Code. Start a new agent session in the project you want to review after copying. Direct copies use the skill name without the plugin prefix. Claude's `/skill-name` syntax is documented in its [skills guide](https://code.claude.com/docs/en/skills).

Selecting either review skill installs both matching skills so review-and-fix routing works; selecting `herdr-orchestrate` includes that pair and the Herdr skill exported by the local `herdr --skill` command. Existing dependencies must match their source: this checkout for bundled skills, or the installed Herdr release for `herdr`. Installing all skills without `--force` skips dependents of an incompatible existing copy, warns, and continues with unrelated skills. An explicit dependent selection fails before any copies change unless replacement of its dependency is also selected with `--force`. Each host can run the other as an external reviewer.

The installer preserves automatic dependencies even with `--force`. To replace a differing dependency, select both explicitly: `scripts/install.sh codex --force panel-review review-fix-loop`. Use `--dest <directory>` before skill names to select a different skills directory; this also supports isolated installation checks without changing your agent configuration.

### Cross-machine Orchestration Setup

The remote execution instructions in this section apply to unconfined runs, the default. For an enforced run, follow [agent communication](plugins/jig-orchestration/skills/herdr-orchestrate/references/communication.md#enforced-runs), verify the local Linux host, and provision every model inside its assigned boundary. Unsupported hosts stop before admission; the runtime does not silently switch to the unconfined route.

Install the Herdr binary using its own setup on the machines that run it. This installer does not download or install the binary; it exports the matching skill from the local `herdr --skill` command into the selected agent profile. The coordinator and any worker that controls Herdr need that skill. An implementation worker that only performs its assigned coding task does not.

Install `jig-orchestration` in the coordinator's selected Codex or Claude Code profile and `jig-review` in every profile that drives review. Marketplace installation does not run this repository's installer or resolve these dependencies. Install both plugins where needed, then install the Herdr skill separately from your `jig-skills` checkout into the same profile. In Codex:

```sh
codex plugin add jig-review@jig-skills
codex plugin add jig-orchestration@jig-skills
scripts/install.sh codex --dest "$HOME/.codex-featherenvy/skills" herdr
```

In Claude Code, with that profile's `CLAUDE_CONFIG_DIR` selected:

```sh
claude plugin install jig-review@jig-skills
claude plugin install jig-orchestration@jig-skills
scripts/install.sh claude --dest "$HOME/.claude-featherenvy/skills" herdr
```

For a direct installation into a particular profile, selecting the orchestration skill also installs the Herdr skill and both review skills:

```sh
scripts/install.sh codex --dest "$HOME/.codex-featherenvy/skills" herdr-orchestrate
scripts/install.sh claude --dest "$HOME/.claude-featherenvy/skills" herdr-orchestrate
```

Replace the example destination with the selected profile's skills directory. Without `--dest`, Codex installation uses `${CODEX_HOME:-$HOME/.codex}/skills` and Claude Code installation uses `${CLAUDE_CONFIG_DIR:-${CLAUDE_HOME:-$HOME/.claude}}/skills`. Run the installer on each assigned machine with its actual profile path. A review-only driver profile can select `review-fix-loop`; an implementation worker needs its task's skills and toolchain.

Explicitly selecting `herdr` or `herdr-orchestrate` requires a working local `herdr --skill`; a missing or unusable command fails before any skill copies change. An all-skills installation warns and skips orchestration when that export is unavailable, while continuing with unrelated skills. No network access is needed for the export.

An all-skills installation also preserves a differing existing Herdr skill and skips orchestration, including with `--force`; unrelated selected skills still update. Replace Herdr through an explicit selection when ready to update that dependency.

Matching automatic dependencies are preserved, including with `--force herdr-orchestrate`. Differing dependencies require explicit replacement: use `--force herdr herdr-orchestrate` to replace the Herdr skill and orchestration skill, or `--force herdr herdr-orchestrate review-fix-loop panel-review` to replace all four, with the same destination. For a plugin installation, refresh only the exported Herdr skill with `scripts/install.sh codex --dest "$HOME/.codex-featherenvy/skills" --force herdr`, or `claude` with that profile's skills directory, after a Herdr upgrade.

Orchestration registers each agent's native session identity, and its scheduler verifies the coordinator's. Herdr reports that identity only when its integration for the agent is installed in the agent's profile. Check `herdr integration status` with the profile selected (`CODEX_HOME` for Codex, `CLAUDE_CONFIG_DIR` for Claude Code), and install a missing integration with Herdr's own `herdr integration install codex` or `herdr integration install claude`. The integration adds Herdr's hook to that profile.

Before admission, the skill checks the selected skill paths and versions, managed Herdr endpoint, review runtimes and authentication, tracker authority, GitHub access, and required SSH routes. A failed reverse route can require coordinator-mediated transitions; it does not prove the remote worker cannot execute. Setup or upgrades are separate operations, and active runs retain their working versions. These checks establish readiness, not permission for merges or deployment.

### Requirements

Start with an authenticated Codex, Claude Code, or Antigravity installation. Marketplace/plugin installation requires the `plugin` commands of Codex, Claude Code, or Antigravity (`agy`); direct copying requires Git and a POSIX shell. The extra runtimes below are needed only for the corresponding helpers or external reviewers, not for every skill.

| Feature | Additional requirements |
|---|---|
| Planning canonical-schema validator (optional) | Python ≥ 3.10 |
| Herdr orchestration | Python ≥ 3.10 on POSIX, a Codex or Claude Code coordinator, installed Herdr CLI and its matching skill on controlling profiles, Herdr's integration for each coordinator and worker agent, genuine managed Herdr sessions, Git and authenticated GitHub CLI, Beads Rust (`br`) or working Python Beadroll (`bead`), registered SSH routes for remote hosts, and the review requirements below on review drivers. |
| Enforced orchestration (opt-in) | One local Linux execution host, Bubblewrap with working user/mount/network/PID namespaces, a successful `verify-host` receipt, private task clones, explicit provider/tool profiles and the matching review pair. macOS and remote execution remain unconfined. |
| Rust abstraction-police collector | Python ≥ 3.11 |
| Rust Fowler and duplication scanners | Python ≥ 3.10 |
| Ruby/Rails scanner | Ruby; Minitest for its smoke tests |
| TypeScript/React scanners | Node.js; use Node 22 or newer. The duplication scanner also needs an existing `typescript` package in the target repository or a global installation. |
| Panel review and review-fix loop | Node.js ≥ 22, in Codex, Claude Code, or Antigravity. The native Codex reviewer needs Codex subagents. Linux, macOS, or Windows through WSL; native Windows is unsupported by the external adapters. |
| Review-fix controller | Git ≥ 2.42; Linux `flock` or macOS Python 3. Uses the existing project's validation environment; isolated validation is opt-in. |
| Claude pass in panel review | Installed, authenticated [Claude Code](https://claude.ai/code) CLI |
| Codex CLI pass in panel review (`--codex-runtime cli`, and every Codex pass in Claude Code or Antigravity) | Installed, authenticated Codex CLI with file-based credentials (`auth.json`) in the selected home |
| Account selection per launch (`--claude-launcher`, `--codex-launcher`) | [Jig](https://github.com/bpcakes/jig-sh) `jig` CLI from a release that includes `launch --auto` (newer than 0.8.0) |
| Cursor pass in panel review | Installed, authenticated [Cursor Agent](https://cursor.com/) CLI |
| Antigravity pass in panel review (and default balanced review-fix loop on Antigravity) | Installed, authenticated [Antigravity](https://antigravity.google/) CLI (`agy`) on `PATH`, including when invoked from Antigravity App 2.0 or IDE. The optional sandboxed shell needs unprivileged user namespaces on Linux. |

Scanners generate investigation leads; the agent validates them against source and consumers. Project builds and tests require that project's own toolchain and dependencies. See individual skill documentation for scanner commands and constraints.

## Scope and Examples

Run skills from the project you want assessed. Name the scope in your request: current working changes, a feature branch, a base reference, or specific files and directories. For most focused diff reviews, current working changes means staged and unstaged changes; consult the selected skill for exclusions and other supported inputs.

Enter these examples in Codex with the relevant plugins installed. In Claude Code, replace the leading `$` with `/`. Replace sample paths and branch names with yours.

Deliver a selected batch across registered machines:

```text
$jig-orchestration:herdr-orchestrate Use Herdr to deliver tasks APP-12 and APP-13 through GitHub PRs to main. Use one execution slot on each of the registered local and remote profiles. Keep merges subject to our existing review policy; do not deploy.
```

Add "with enforced isolation on the verified local Linux host" to confine every agent on a single supported host.

Run controls are distinct: “finish current” freezes admissions, “pause” fences new stages while active jobs settle, and “cancel active executions” requests and verifies termination. Resume preserves holds and consumed limits. Execution slots limit task pipelines; reviewer fanout is separate, and an optional unfinished-task cap also counts parked tasks. Dollar and token checkpoints cannot promise a hard spending ceiling.

Create a plan for a cross-component change:

```text
$jig-planning:planning-workflow Plan this migration using repository evidence. Prefer existing components and include verification and recovery proportionate to the risk.
```

Review a React branch for Effect and cleanup problems:

```text
$jig-typescript:react-hooks-effects-review Review this feature branch against main. Report findings; do not edit code.
```

Get a Ruby/Rails refactoring plan for named directories:

```text
$jig-ruby:fowler-ruby-rails-refactoring Assess app/models and app/controllers. Return a prioritized, behavior-preserving plan; do not edit code.
```

Apply Rust simplifications within a directory:

```text
$jig-rust:rust-simplify Simplify my current working changes in crates/api, preserving behavior. Apply the edits and run relevant checks.
```

Request independent reviews of working changes:

```text
$jig-review:panel-review --reviewers claude,codex
```

Review, fix, test, and freshly re-review working changes:

```text
$jig-review:review-fix-loop --base main
```

The review example returns merged findings plus reviewer and coverage notes. The loop example appends a commit per repair round and reviews the full range from the pinned base. It defers unrelated pre-existing defects for separate tracking, even when they are worth fixing. Required validation still gates convergence. Use `--commit-mode none` to leave changes uncommitted. Repair defaults to `--fix-mode balanced`: diagnose the demonstrated cause and repair the responsible boundary, expanding scope when evidence warrants it. Use `--fix-mode comprehensive` for broader investigation of related mechanisms and recurrence risks, or `--fix-mode minimal` for focused investigation with the same causal-repair standard. See [panel-review usage](docs/panel-review.md) for branch scope, reviewer selection, and failure handling, and [review-fix-loop usage](docs/review-fix-loop.md) for convergence and stopping rules.

Automatic selection follows the requested task. Abstraction, duplication, Fowler refactoring, and component API assessments require a request for that kind of design analysis; routine coding and general review do not start those audits. Natural-language requests work without naming the skill. Correctness reviews, simplification, and review orchestration retain their existing task boundaries.

Some skills use different inputs:

- Fowler refactoring, abstraction police, and duplication unification can assess requested repositories or paths, including unchanged code. The TypeScript duplication skill defaults to the current directory.
- `swift-simplify` focuses on uncommitted Swift code and directly related support files. `typescript-type-system-review` can review pasted code.

## Troubleshooting and Updates

### Plugin or skill is missing

Check that the marketplace is registered and the plugin is available, then install the intended plugin explicitly:

```sh
codex plugin marketplace list
codex plugin list --marketplace jig-skills --available --json
codex plugin add jig-rust@jig-skills
```

If an installed plugin is disabled, select it in the Codex plugin UI and enable it. Start a new Codex session after installation or enabling. If autocomplete still looks stale, quit and restart Codex, then try the full `$jig-rust:rust-error-handling-review` name. A direct-copy installation uses `$rust-error-handling-review` instead.

If `codex plugin` is unavailable, use [direct skill copy](#direct-skill-copy) or upgrade Codex through your existing installation method.

In Claude Code, open `/plugin` to check the marketplace and installed plugins, or run `claude plugin marketplace list` and `claude plugin list` from a shell. Marketplace skills use the `/jig-rust:rust-error-handling-review` form; direct copies use `/rust-error-handling-review`.

### Update marketplace plugins

Refresh the Git marketplace snapshot:

```sh
codex plugin marketplace upgrade jig-skills
```

To replace an installed plugin's cached copy with the refreshed marketplace version, reinstall that plugin:

```sh
codex plugin remove jig-rust@jig-skills
codex plugin add jig-rust@jig-skills
```

Repeat for other plugins you use, then start a new session. Removal deletes the plugin's local cache; preserve any edits you made inside that cache first. For a marketplace registered from a local checkout, update that checkout with Git instead of using the Git-marketplace snapshot command.

For Claude Code, refresh the marketplace and update each installed plugin:

```sh
claude plugin marketplace update jig-skills
claude plugin update jig-rust@jig-skills
```

### Update direct copies

From your `jig-skills` clone, fetch the latest repository contents and replace the selected installed copy:

```sh
git pull --ff-only
scripts/install.sh codex --force rust-error-handling-review
```

Use `claude` for Claude Code or `antigravity` for Antigravity instead of `codex`. Omit the skill name to replace all compatible copies. `--force` replaces the entire destination skill directory, including local edits; preserve any customizations first. Restart the agent after updating.

### An old or duplicate skill still appears

Marketplace installation does not remove earlier direct copies, and direct-copy updates do not remove renamed skills. Check the [direct-copy destinations](#direct-skill-copy) and any personal `~/.agents/skills` directory for old copies. The former `comprehensive-review` skill is now `panel-review` in `jig-review`; update `panel-review` and `review-fix-loop` together. The former `dup-unifier` skill is now `rust-dup-unifier` in `jig-rust`. Keep any local edits before removing an obsolete copy, and use the qualified plugin name when choosing a marketplace skill.

### A scanner or external reviewer fails

Check the [feature-specific requirements](#requirements). A missing TypeScript dependency prevents the AST duplication scanner from running; it never installs packages itself. Missing reviewer authentication, a dirty checkout for branch review, and limited evidence coverage are explained in the [review troubleshooting guide](docs/panel-review.md#troubleshooting).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for repository layout, documentation expectations, and the checks relevant to each helper. To report a problem, [open an issue](https://github.com/bpcakes/jig-skills/issues) with the skill name, installation method, agent/runtime versions, scope, and observed versus expected behavior. Redact secrets from logs and examples.
