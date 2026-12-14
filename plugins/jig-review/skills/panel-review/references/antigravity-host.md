# Antigravity host

Read this when the parent agent is Antigravity (CLI, App 2.0, or IDE). It replaces only the Codex-specific mechanics: native Codex subagents, forwarder children, and yielded tool-cell handles. Reviewer selection, the task brief, scope capture, read-only rules, merging, and the review-fix controller protocol are unchanged.

## Options

Pass `--host antigravity` to `review-options.mjs`, to `loop-options.mjs`, and to the review-fix controller's `init`. If one of them prints a note that `--host` was not given, its result used the Codex host's defaults. Rerun `review-options.mjs` or `loop-options.mjs` with `--host antigravity`. A run that `init` created that way keeps those defaults, and another `init` is refused while that run is active: report it to the user instead of running it. Antigravity has no native Codex subagent, so Codex always reviews through the `codex-review.mjs` CLI adapter: `codex.runtime` is `cli`, and `--codex-runtime native` is rejected. That reviewer uses the model and reasoning effort from the selected Codex home's `config.toml` unless `--codex-model` or `--codex-effort` is given. Defaults on this host:

- panel review: Claude plus Codex;
- review-fix loop, balanced policy: two independent Antigravity CLI reviews;
- review-fix loop, strict policy: Claude plus Codex.

Every reviewer is an independent CLI process started by a bundled adapter; none runs through `invoke_subagent`, which cannot pass arbitrary `--antigravity-model` IDs or isolate repository `.agents` configuration, hooks, and MCP servers. Running Antigravity as a reviewer (including the balanced review-fix loop default) requires an installed, authenticated `agy` executable on `PATH`, even when invoked from Antigravity App 2.0 or Antigravity IDE. When compatible Jig is available, omitted Claude and Codex launchers default to `auto`. Selected external CLIs need the prerequisites in [external reviewers](external-reviewers.md).

## Sandbox and approvals

Antigravity's terminal sandbox blocks network access, provider credential homes outside the workspace (`~/.claude`, `~/.codex`, `~/.cursor`, `~/.gemini/antigravity-cli`, and Jig homes), nested sandboxes (`codex --sandbox`, `cursor-agent --sandbox`, `agy --sandbox`, `sandbox-exec`, and `bwrap`), and writes inside `.git/`.

- Keep read-only local helpers (`review-options.mjs`, `loop-options.mjs`, `resolve-scope.mjs`, `scope-fingerprint.mjs`, `review-brief.mjs`, `review-handoff.mjs`, and `review-fix-loop.mjs plan-validation` / `status`) inside the sandbox for normal checkouts. If a linked worktree's main Git directory lies outside the workspace and the sandbox blocks access, rerun only that command with `BypassSandbox: true`.
- Run every external reviewer adapter (`claude-review.mjs`, `codex-review.mjs`, `cursor-review.mjs`, `antigravity-review.mjs`) and every mutating review-fix controller command (`init`, `run`, `advance`, `submit`, `answer`, `reconcile-upstream`, `release`, `prune`) with `BypassSandbox: true`. If the host declines approval, stop or mark that reviewer failed rather than substituting another provider.
- Prefer literal resolved paths over shell variable expansions or command substitutions so command-prefix approvals stay reusable.

## Panel review

Prepare the brief, scope capture, and each selected adapter command exactly as [parallel-review-runtime.md](parallel-review-runtime.md) and [external-reviewers.md](external-reviewers.md) describe, then start the adapters yourself instead of spawning forwarder children:

1. Create one private artifact directory `<artifacts>` outside the checkout (`mktemp -d`).
2. In a single turn, start every selected adapter as its own `run_command` call with `BypassSandbox: true`, `WaitMsBeforeAsync: 500`, `NotificationTimeoutSeconds: 1800`, and `--pid-file <artifacts>/<provider>.pid`, redirecting stdout to `<artifacts>/<provider>.report` and stderr to `<artifacts>/<provider>.log`.
3. Inspect each `run_command` result immediately. Any command that finished within the 500 ms wait window returns an inline exit code and produces no later notification; treat it as already finished. Only when one or more adapters were backgrounded (returned a background task ID) should you end the turn (call no more tools) and wait for their completion notifications. Do not poll with `manage_task` `status`, `schedule`, or shell `sleep`, rerun a command, start another reviewer, or edit the checkout while any backgrounded reviewer is still running.
4. A reviewer completed only when its final status (either the inline exit code from `run_command` or its background completion notification) reports exit code 0 and its report file is non-empty. Otherwise mark it failed with a sanitized excerpt of its log that omits home paths. A backgrounded task without a completion notification is still running; never start a duplicate.
5. To cancel a running reviewer, do not call `manage_task` `kill` first: `manage_task` `kill` terminates the command abruptly without delivering `SIGTERM`, which skips adapter cleanup and leaves its detached provider process group running. Instead, read the PID from `<artifacts>/<provider>.pid`, run `kill -TERM <pid>` with `BypassSandbox: true`, and wait for the background task's completion notification. The adapter then removes repository evidence at once, terminates its provider process group, and removes its private files and PID file. Fall back to `manage_task` `kill` only if the adapter fails to exit after the bounded cleanup period.

Then collect, verify, and merge the reports as usual.

## Review-fix loop

Run `plan-validation` and `status` in the foreground (sandboxed for normal checkouts). Run `init`, `submit`, `answer`, `reconcile-upstream`, `release`, and `prune` in the foreground with `BypassSandbox: true`, because they write inside `.git/jig/review-fix/`. Start each `run` via `run_command` with `BypassSandbox: true`, `WaitMsBeforeAsync: 500`, and `NotificationTimeoutSeconds: 1800`, redirecting stdout to `<artifacts>/run-out.json` and stderr to `<artifacts>/run-err.log`. If `run_command` returns an inline exit code (common when `run` immediately reaches a terminal outcome, contract question, or native triage or repair assignment within 500 ms), read `<artifacts>/run-out.json` (or `<artifacts>/run-err.log` on non-zero exit) immediately — no completion notification will arrive. If `run_command` returns a background task ID instead, end the turn and read the result after its completion notification; do not start `advance`, `status`, or another `run` while that background task is active. The controller runs every reviewer through its bundled bridges, so no review assignment needs a subagent from this session. `run` returns at a terminal outcome, a contract question, or a triage or repair assignment: complete that assignment in this session as [assignments.md](../../review-fix-loop/references/assignments.md) describes, write the result JSON outside the checkout, `submit` the result, and start `run` again.

Stopping a background `run` leaves its reviewer and validation jobs owned by the run. Resume with `run --run <same path>`; do not start a new run.
