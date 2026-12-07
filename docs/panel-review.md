# Panel Review

[Back to the skill catalog](../README.md#jig-review)

`jig-review:panel-review` runs independent reviews of the same Git changes and merges their findings. It runs inside Codex or Claude Code. In Codex, a native subagent performs the Codex review and forwarders run the selected external CLIs. In Claude Code, every reviewer, including Codex, runs as an independent CLI process.

Invoke this skill explicitly by name. Both hosts disable automatic invocation; a request for an adversarial review, first-principles analysis, or ablation tests does not select this workflow.

The default reviewers are Claude Code and Codex. Cursor and Antigravity are optional. Review-only requests stop at the report. Ordinary review-and-fix requests route to [review-fix-loop](review-fix-loop.md) without another authorization question. Explicit “once” or “do not re-review” requests permit one repair phase after all reviewer reports are frozen.

Researching material open questions is part of every review. Reviewers and the parent inspect available evidence, incorporate the answers into findings and suggested fixes, and flag only the decisions or missing evidence that still need user input. The report explains what was checked and which recommendation depends on the answer. Research does not authorize applying fixes.

## Setup and Invocation

Install `jig-review` using the marketplace instructions for [Codex](../README.md#install-with-codex) or [Claude Code](../README.md#install-with-claude-code). You need Node.js 22 or newer. External adapters support Linux, macOS, and Windows through WSL.

Each selected external reviewer needs its installed, authenticated CLI: `claude` for Claude Code, `cursor-agent` for Cursor, `agy` for Antigravity, and `codex` when Codex runs with `--codex-runtime cli`, which reviews from a private home that carries the selected account's `auth.json` and the model settings in its `config.toml`, with its instructions, skills, and MCP servers left out. These passes consume provider usage. A native Codex-only review in Codex does not need any external CLI; in Claude Code, every Codex pass needs the `codex` CLI. When compatible Jig is available, omitted Claude and Codex launchers default to `auto` (Codex uses the CLI runtime). Explicit `none` disables detection; a Claude config directory or explicit native Codex runtime preserves that choice. Native-only Codex effort also preserves native execution. With automatic launchers, [Jig](https://github.com/bpcakes/jig-sh) selects the home with the most remaining subscription headroom for each launch; it needs the `jig` executable from a release that includes `launch --auto`.

Enter these prompts in Codex from the repository being reviewed. In Claude Code, use `/jig-review:panel-review` with the same options:

| Task | Prompt |
|---|---|
| Review working changes with the defaults | `$jig-review:panel-review` |
| Review with all four providers | `$jig-review:panel-review --all-reviewers` |
| Store final findings in Beads | `$jig-review:panel-review --log-to-beads` |
| Use only native Codex | `$jig-review:panel-review --reviewers codex --codex-runtime native` |
| Add Cursor | `$jig-review:panel-review --reviewers claude,codex,cursor` |
| Use Codex and Cursor | `$jig-review:panel-review --reviewers codex,cursor` |
| Add Antigravity | `$jig-review:panel-review --reviewers claude,codex,antigravity` |
| Review a branch against a named base | `$jig-review:panel-review --base main` |
| Review a branch together with local changes | `$jig-review:panel-review --base main --include-working-tree` |
| Choose a Cursor model by ID | `$jig-review:panel-review --reviewers cursor --cursor-model sonnet-4-thinking` |
| Choose Cursor effort | `$jig-review:panel-review --reviewers codex,cursor --cursor-effort xhigh` |
| Enable Cursor fast mode | `$jig-review:panel-review --reviewers codex,cursor --cursor-effort xhigh --cursor-speed fast` |
| Choose an Antigravity model by ID | `$jig-review:panel-review --reviewers antigravity --antigravity-model gemini-4-neon-xhigh` |
| Let Antigravity run sandboxed commands | `$jig-review:panel-review --reviewers codex,antigravity --antigravity-shell sandbox` |
| Set native Codex effort | `$jig-review:panel-review --reviewers codex --codex-runtime native --codex-effort high` |
| Select Astra explicitly | `$jig-review:panel-review --reviewers codex --codex-model gpt-6-astra --codex-effort high` |
| Use a separate Claude profile | `$jig-review:panel-review --claude-config-dir ~/.claude-appleid` |
| Spread reviewer usage across accounts | `$jig-review:panel-review --claude-launcher auto --codex-launcher auto` |
| Run Codex as an independent CLI process | `$jig-review:panel-review --reviewers claude,codex --codex-runtime cli` |
| Exclude one path for this run | `$jig-review:panel-review --scope branch --exclude-path .agent/` |
| Exclude several paths | `$jig-review:panel-review --exclude-path .agent/ --exclude-path generated/reports/` |

For a direct-copy install, replace `$jig-review:panel-review` with `$panel-review` in Codex or `/panel-review` in Claude Code. In Claude Code, the skill runs Codex only through its CLI adapter: `--codex-runtime native` is rejected, and `--codex-effort` uses the CLI range `minimal|low|medium|high|xhigh`.

Native Codex model and effort inherit the host when omitted. Explicit overrides require host/account support; the parser accepting a value does not prove provider availability. Preserve Claude, Cursor, and Antigravity selections independently. See the [evaluation guide](skill-evaluations.md) for controlled Astra trials and the distinction between requested and reported configuration.

`--all-reviewers` is shorthand for `--reviewers claude,codex,cursor,antigravity`. Do not combine the two selection forms. Reviewer-specific controls still apply, for example:

```text
$jig-review:panel-review --all-reviewers --cursor-effort xhigh --cursor-speed fast
```

## Scope

The default is working-tree scope: staged, unstaged, and untracked changes, including changes in initialized tracked submodules. An empty diff ends the review without starting reviewers.

`--base <ref>` selects branch scope. By default it requires a clean checkout, including untracked files and initialized submodules, so reviewers inspect files corresponding to the pinned commit. Add `--include-working-tree` to review committed branch changes plus staged, unstaged, untracked, and initialized submodule changes together. In that mode, findings concern their cumulative effect in final working files and a dirty checkout is allowed. The inclusion flag requires branch scope. Do not combine `--base` with `--scope working-tree`.

`--scope branch` detects the default branch when no base is supplied. On the default branch itself it compares against `origin/<name>` when that exists, so unpushed commits are reviewed. `--scope auto` chooses working-tree scope when changes exist and branch scope otherwise; naming `--base` selects branch scope either way. A bundled helper applies these rules, so an invalid combination or an unresolvable base stops the review with its message instead of being reinterpreted. Do not combine `--scope auto` with `--include-working-tree`: that combination is rejected before checkout inspection so the command does not change validity as the checkout becomes dirty. Use `--scope branch --include-working-tree` or `--base <ref> --include-working-tree` instead.

Use repeatable `--exclude-path <path>` arguments for one review. Each value is a literal repository-relative path and excludes that path plus everything below it, whether tracked or untracked. Globs and negation are intentionally unsupported.

For permanent repository policy, commit a root `.reviewignore` file:

```text
# Large agent transcripts are not product code.
.agent/
generated/reports/
```

Blank lines and `#` comments are ignored; entries use the same literal path semantics as `--exclude-path`. Working-tree reviews read `.reviewignore` from `HEAD`. Branch reviews read it from the selected base commit, so a branch cannot hide its own files by adding an ignore entry. A new or edited policy therefore takes effect once it is in the trusted revision; use `--exclude-path` for the current run. `.reviewignore` cannot exclude itself, and exclusions never waive branch scope's clean-check.

This skill reviews diffs. For unchanged code, select a focused skill that supports repository or path assessment.

## Continuing into repairs

After the review, “ok address” or “fix those” continues into the repair loop using the saved review handoff. The controller verifies and repairs the existing findings without repeating discovery; fresh independent reviews follow validation of the repaired files. The report links the handoff stored outside the checkout. Missing or stale evidence is explained rather than silently replaced with another review. See the [handoff format and commands](../plugins/jig-review/skills/panel-review/references/review-handoff.md).

The handoff retains researched answers, evidence, and revised recommendations for the repair contract. A request to research remaining questions and then address findings authorizes that continuation; only repairs dependent on unresolved user input wait for an answer.

## Reading the Result

The report leads with findings and identifies which reviewers independently reported each issue. Review notes disclose reviewer failures, each completed reviewer's evidence coverage, the launcher mode, intentional path exclusions and their policy source, Claude file access, and whether the scope fingerprint was verified unchanged. A failed Claude reviewer's note carries Claude's own error message, such as a usage limit or a rejected model. A branch review that includes the working tree also reports exact counts and bounded lists of tracked paths differing from the index, untracked paths absent from it, and submodules with inner working changes. Truncation and capture-issue markers make capped or incomplete staging guidance explicit. Before committing, re-stage intended tracked paths, add intended untracked paths, and commit dirty submodule changes inside each submodule before staging its parent gitlink. Otherwise a commit can record code different from the reviewed files, including defects the reviewers correctly treated as superseded by later working changes. With only one completed review, the result is labeled as a single-reviewer report.

For every external review, the adapters supply numbered pages of patch evidence. The `Evidence coverage` summary distinguishes:

- `reviewer-attested`: the reviewer returned valid receipts for every captured page and claimed to review them. This demonstrates page access and a claim of review, not review quality.
- `limited`: pages were missing or had invalid receipts, or capture omitted evidence. A limited review must retain those qualifications even if no findings were reported. A smaller review that fits inline is labelled `limited` as well when capture omitted something, such as a binary untracked file; the adapter adds the label itself rather than relying on the reviewer to mention it.

Fingerprint verification establishes scope stability. It does not prove complete coverage or a bug-free change. If the scope changes during the review, the results cannot be presented as reviews of the same changes.

Zero verified pages or a refusal yields no review. The panel surfaces partial findings with limited coverage. The repair loop requires every page and a valid structured result before counting a provider toward convergence. Capture is bounded to 16 MiB of source text and 2,048 pages. Each included file patch is limited to 2 MiB. A patch that exceeds that limit or the remaining total budget is omitted in full, with its header and reason recorded; capture continues to later files. Restricted Cursor reviews also omit tracked and untracked `.env*` files from the evidence pages and report limited coverage. Paged untracked files share the 16 MiB capture budget. Binary, unreadable, and budget-exceeding files are omitted and disclosed.

Evidence lives in a private temporary directory. The adapter removes it when the review finishes. When a review is cancelled, including by closing the terminal, the repository evidence goes at once and the rest follows as soon as the provider has stopped. An adapter that is killed outright cannot clean up, so each adapter also removes `jig-review-evidence-*` directories left untouched for more than a day when it starts. See the [external-reviewer reference](../plugins/jig-review/skills/panel-review/references/external-reviewers.md) for capture details, deadlines, and cleanup.

## File Access and Project Hooks

Claude defaults to `--claude-file-access restricted`: its read-only file tools are confined to the reviewed working directory and, for paged evidence, the adapter's private temporary evidence directory. The adapter enables Claude safe mode and exposes only `Read`, `Glob`, and `Grep`.

Use `--claude-config-dir <absolute-path|~/path>` to select a Claude Code profile for one review:

```text
$jig-review:panel-review --reviewers claude,codex --claude-config-dir ~/.claude-appleid
```

The adapter expands `~/`, then sets `CLAUDE_CONFIG_DIR` only for the spawned Claude process. Relative paths and `~other-user` forms are rejected. This option requires Claude in `--reviewers`; it does not affect Codex, Cursor, or Antigravity. Claude Code uses that directory for its settings, session history, and plugins, as documented in the [Claude Code settings guide](https://code.claude.com/docs/en/settings).

When the review intentionally requires access elsewhere on the machine, request:

```text
$jig-review:panel-review --claude-file-access host
```

`host` removes the directory restriction while retaining read-only tools. The review notes disclose this expanded boundary. Large diffs do not require host access.

### Cursor confinement

Cursor reviews the Git evidence captured from the selected checkout. Its working directory, workspace and additional root all point to the private evidence pages. The adapter creates and removes a fresh home, CLI profile and data store for each run. Repository MCP definitions, workspace approvals, project hooks and rules are outside configuration discovery. Context beyond the captured patches may be unavailable.

The default profile selects allowlist approval, a workspace read boundary and an enabled sandbox. It denies shell, writes, every MCP tool, environment files and common cloud, SSH, Kubernetes, Cursor, Claude and Codex credential paths. `--trust` applies to the private evidence workspace. The adapter also runs the entire Cursor process under macOS Seatbelt or Linux Bubblewrap. It grants access to the evidence workspace, the private session directories, and the runtime files needed to start the CLI and connect to Cursor. Linux requires a working `/usr/bin/bwrap` with user namespaces. If the OS cannot start the sandbox, the review fails before Cursor receives the assignment. Treat source text intentionally included in a patch or task brief as disclosed to the selected provider.

An explicit `--cursor-file-access host` borrows approval, sandbox network settings and permissions from `cli-config.json`. Cursor looks in `CURSOR_CONFIG_DIR`, then `$XDG_CONFIG_HOME/cursor`, then `~/.cursor`. The adapter still creates a private profile and excludes repository MCP configuration. The report marks this mode **unconfined**. Its header and private `meta.json` record the model Cursor reported, configured approval mode and explicit sandbox flag. The metadata also records the requested model, reported permission mode when available, and evidence coverage.

Cursor selects `CURSOR_AUTH_TOKEN` before `CURSOR_API_KEY`. For a normal installed CLI, the adapter can borrow the logged-in account's access grant read-only from macOS Keychain or the platform's Cursor authentication file. Setting `AGENT_CLI_CREDENTIAL_STORE=file` selects file-based sign-in. Selecting `memory` requires an explicit credential for a new session. The provider uses a private in-memory store. An expired grant or unsupported credential store requires renewed sign-in or an explicit Cursor credential. Custom Cursor binaries require an explicit credential. Relative executable paths and relative entries in `PATH` resolve against the reviewed repository. Restricted mode grants a custom executable access to its own file and the runtime libraries.

Claude and Codex receive their own API credentials and profile settings, subject to the existing selected-account rules. All three adapters exclude unrelated provider credentials, cloud variables, parent session markers, shell startup and loader overrides, and arbitrary environment variables. A verified orchestration namespace supplies its own scoped communication settings. The native Codex reviewer is managed by its host.

Use `cursor-agent --list-models` to see the IDs available to your account. Pass an ID with `--cursor-model <model-id>`. Combining it with `--cursor-effort` or `--cursor-speed` is an error.

With the preset flags, Cursor defaults to `cursor-grok-4.6-high`. For example, this selects `cursor-grok-4.6-xhigh-fast`.

```text
$jig-review:panel-review --reviewers codex,cursor --cursor-effort xhigh --cursor-speed fast
```

Antigravity runs `agy --print` in a private temporary directory, never in the repository. Antigravity loads and runs the rules, hooks, MCP servers, and skills of whatever directory it works in, so the adapter gives it the repository only through a read rule: the reviewer can read the files, and nothing in the repository configures the session. For the same reason the review fails before it starts when your temporary directory (`TMPDIR`) is inside the repository or any other Git checkout. Writes, MCP tools, and URL tools are denied.

By default the Antigravity reviewer cannot run commands. It reads files with its file tool and receives a listing of the repository's files, because that tool cannot list or search. `--antigravity-shell sandbox` adds commands such as `grep` and `git log`, confined by Antigravity's terminal sandbox, which blocks network access. The adapter also takes away the sandbox's own write access to tool caches such as `~/.cache`, so commands can write only to a scratch directory that is deleted after the review. On Linux that sandbox needs unprivileged user namespaces; keep the default where they are restricted.

Use `agy models` to see the model IDs available to your account. Each ID includes its effort level. The default is `gemini-4-neon-high`:

```text
$jig-review:panel-review --reviewers codex,antigravity --antigravity-model gemini-4-neon-xhigh
```

Two limits apply to every Antigravity review. Your own global Antigravity customizations (rules, hooks, MCP servers, and skills in your home directory) still load, because the CLI has no option to turn them off for one run. Each review is also kept in your local Antigravity conversation history.

## Troubleshooting

| Symptom | What to do |
|---|---|
| A selected CLI is missing or unauthenticated | Install and authenticate that CLI through its normal setup, or explicitly select available reviewers with `--reviewers`. |
| Claude uses the wrong account or profile | Pass `--claude-config-dir ~/.claude-profile-name`; verify that directory already contains the intended Claude Code configuration. |
| One account keeps hitting its usage limit | Pass `--claude-launcher auto` and `--codex-launcher auto`; Jig picks the home with the most headroom per launch. Inspect candidates with `jig claude homes --usage` or `jig codex homes --usage`. Concurrent reviewers may still share a home. |
| Branch review refuses a dirty checkout | Keep the user's checkout. Add `--include-working-tree` when the requested scope includes branch and local changes, or choose `--scope working-tree` for pending changes only. For committed-only scope, report the conflict; do not create a temporary worktree or stash local work to bypass it. |
| A large tracked directory overwhelms review evidence | Add a literal `--exclude-path <directory>` for one run, or commit it to the root `.reviewignore` for permanent policy. |
| Review stops because there is no diff | Select the intended branch/base, or use a repository-capable focused skill for unchanged code. |
| Evidence coverage is limited | Read the reported omissions or missing pages. Narrow the change set and rerun if fuller coverage is needed. |
| Scope fingerprint changes | Finish other edits or background writers, then rerun the review over a stable scope. |
| A model, effort, or speed is rejected | Choose a supported value explicitly. The skill does not silently substitute models, effort levels, or Cursor speed. |
| Antigravity fails with “discarded its report because an action needed approval” | The reviewer tried something the read-only rules would have to ask about, such as reading outside the repository, and headless Antigravity then drops the whole report. Rerun the review; if it recurs with `--antigravity-shell sandbox`, use the default shell mode. |
| Cursor still requests interactive workspace trust | Check that the installed `jig-review` includes the `--trust` adapter change; follow the [plugin update steps](../README.md#update-marketplace-plugins). |

The [skill entrypoint](../plugins/jig-review/skills/panel-review/SKILL.md) defines routing and the overall workflow. The [reviewer controls](../plugins/jig-review/skills/panel-review/references/reviewer-options.md) and [report contract](../plugins/jig-review/skills/panel-review/references/review-output.md) have dedicated references. The [runtime reference](../plugins/jig-review/skills/panel-review/references/parallel-review-runtime.md) documents orchestration and evidence handling for maintainers.

## Task intent and causal findings

All reviewers receive the same pinned task brief: intended behavior, sourced requirements, constraints, non-goals, and unknowns. Reports cover omitted requirements as well as regressions in changed lines. Recommendations identify the responsible boundary and check relevant callers and counterevidence; a shared-layer change is warranted only when that layer owns the broken behavior.

With `--log-to-beads`, verified findings that remain actionable at the end of the turn are stored in the existing local Beads database. The flag is optional; ordinary reviews do not access Beads. Repeat findings reuse active issues, and the final response includes issue IDs and any logging failure. This also applies after authorized repairs: fixed findings are not filed. No tracker is initialized and no second task scheduler is introduced. See the [logging contract](../plugins/jig-review/skills/panel-review/references/beads-logging.md) for supported stores, deduplication, and synchronization behavior.
