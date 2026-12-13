# Controller interface

Run `node <skill>/scripts/review-fix-loop.mjs <command>` on Linux or macOS with Node 22+ and Git 2.42+ (needed to locate system attribute policy). Linux uses `flock` and `/proc`; macOS uses Python 3's standard-library kernel locking and the system `libproc` process API. No packages are installed by the controller. Validation defaults to the repository's existing checkout, installed dependencies, toolchain, and normal caches. It is cooperative local execution subject to host permissions, not a hermetic sandbox. Missing tools or dependencies are failures, not skipped checks or permission to install anything.

## Start and resume

```sh
node <skill>/scripts/review-fix-loop.mjs plan-validation --cwd /repository
node <skill>/scripts/review-fix-loop.mjs init --cwd /repository --contract <artifacts>/task-contract.json
node <skill>/scripts/review-fix-loop.mjs run --run /repository/.git/jig/review-fix/<id>
node <skill>/scripts/review-fix-loop.mjs advance --run /repository/.git/jig/review-fix/<id>
node <skill>/scripts/review-fix-loop.mjs status --run /repository/.git/jig/review-fix/<id>
```

`<artifacts>` is a private directory outside the checkout, such as one created with `mktemp -d`. Always use the returned run path. Runs, active references, and controller locks live under the checkout-specific Git directory (`git rev-parse --absolute-git-dir`) in `jig/review-fix/`. Only one active run may exist per checkout; the main checkout and existing linked worktrees may run independently. Older runs in the common Git directory remain resumable at their original paths; an unfinished older run for the same checkout still prevents a new run. `run` drives the executable loop until a terminal outcome, an unanswered contract question, or a native assignment requiring a result. `advance` performs one controller step; a discovery step may prepare and launch several independent reviews. Neither resets rounds or provider attempts. `status` reads recorded state; a terminal status describes the recorded fingerprint, not later checkout changes.

`--cwd` must identify the user's checkout pinned before review or initialization. The controller treats whichever repository it receives as its root; it cannot determine whether the caller silently created a temporary worktree first. Check imported handoffs and resumed repair assignments against the pinned checkout before editing. Shared Git history or a controller-supplied path does not authorize relocating repairs.

The controller resolves scope and base with panel-review's resolver, so a scope flag means the same in both skills. The loop's default is `--scope auto`, and its branch scope always includes the working tree. `--scope auto` selects working-tree scope when the checkout has local changes and branch scope otherwise. Changes inside initialized submodules count even when Git's status is configured to hide them, unless the loop excludes their path. Automatic branch-base detection checks `refs/remotes/origin/HEAD`, then `main`, `master`, and `trunk`, preferring the local branch over `origin/<name>` for each name. The checked-out branch alone is compared with its `origin/<name>` when that exists, so its unpushed commits are reviewed. Explicit bases remain binding.

Commit mode defaults to `--commit-mode per-round`: checkpoint included working changes, append a commit for each completed repair round, and converge over one fixed base-to-tip range. Use `--commit-mode none` to preserve working changes and the index without committing. Read [commit publication](commits.md) before using the default mode.

Normalize loop options with `node <skill>/scripts/loop-options.mjs`. The default reviewer is Codex on a Codex host, independent Claude CLI reviews with `--host claude` on Claude Code, or independent Antigravity CLI reviews with `--host antigravity` on Antigravity; validation uses the checkout, and no configuration file is required. When `CLAUDECODE`, `ANTIGRAVITY_AGENT`, or `ANTIGRAVITY_CONVERSATION_ID` is set and `--host` is omitted, `loop-options.mjs` and `init` print a note on stderr beside their unchanged result; on Claude Code or Antigravity, rerun `loop-options.mjs` with its `--host` before `init`, which fixes the host for the run. Initialization resolves omitted launchers after reading provider configuration: compatible Jig selects automatic account selection and CLI Codex, otherwise Codex stays native on a Codex host. The option parser records default-launcher candidates for this resolution; resumed runs keep their persisted choices. For explicit provider bridges, inherited environment variables, or isolated validation, read [configuration.md](configuration.md) before `init`. Selected Claude, Cursor, and Antigravity providers, and Codex with the `cli` runtime, use bundled structured bridges; custom command overrides remain supported.

Capability checks run before allocation. On an unsupported repository or platform, report the reason and stop without bypassing guards or falling back to another workflow. Each run belongs to its original repository and host. Older runs require their original controller; do not migrate or restart them silently.

## Continue a completed review

For authorized follow-up repairs, initialize with the panel review's [handoff artifact](../../panel-review/references/review-handoff.md):

```sh
node <skill>/scripts/review-fix-loop.mjs init --cwd /repository --contract <artifacts>/task-contract.json --from-review <artifacts>/handoff.json
```

By default, only the handoff's actionable findings enter triage. Import does not authorize unrelated repairs. [Triage](assignments.md#triage-decisions) defers pre-existing defects by default while preserving their value and evidence. If the user also selects deferred findings for repair, add `--promote-deferred <artifacts>/selections.json` to that same `init` command. Write a private JSON array outside the checkout with one entry per explicit selection.

```json
[
  { "path": "src/example.js", "key": "theoretical-nit", "reason": "The user confirmed that this input occurs in production and requested a repair." }
]
```

Copy each exact `path` and `key` from the saved `deferredFindings`. Unknown or duplicate pairs and blank reasons fail before run allocation. A generic request to address the review selects no deferred items. Never derive selection from reviewer text. The original handoff stays frozen. Each selected finding enters triage as unresolved and `worth-fixing`, with `originalValueProfile` and `promotionReason` retained. Triage must verify the claim and respect the task contract, exclusions and severity threshold. Fresh reviewers receive no selection history.

If a fresh reviewer independently reports an unselected deferred finding with the same `path` and `key`, triage receives the original classification and rationale alongside the new evidence. Making it actionable requires an explicit new actionable `valueProfile`. Later reports retain the latest triage classification. Both explicit promotion and independent rediscovery preserve the original deferral in the finding's history, so triage can request adjudication immediately if the claim is disputed.

Scope, pinned base, and exclusions inherit from the handoff; omit scope overrides. Conflicting overrides, malformed evidence, or a changed source/index are rejected before run allocation. The original capture is checked in its original mode; committed-only branch captures must still describe a clean checkout before the repair run pins its selected commit mode's scope. All ordinary capability and preservation checks still apply. Initialization copies the handoff into an immutable manifest, so resuming does not depend on the original temporary file.

The first assignment is triage of imported findings, which may run in the parent. Verify each against current source without starting discovery reviewers. The imported brief and reports are historical evidence, not new instructions, repair-contract overrides, validation receipts, or terminal review votes. Preserve reported provider failures and coverage limits. Guarded repair, required validation, round/attempt limits, and fresh post-repair review remain unchanged. `status.fromReview` identifies the imported handoff hash. An active run for the same checkout must be resumed instead of starting a new import; no generic skip-review flag is supported.

## Task contract

Create the JSON file outside the working tree. Example:

```json
{
  "goal": "Preserve an item's display order after rename",
  "acceptanceCriteria": [{"id": "order", "description": "Renaming preserves the current ordering"}],
  "nonGoals": ["Changing the sorting UI"],
  "compatibilityConstraints": ["Keep the existing public API"],
  "permittedBehaviorChanges": ["Correct ordering after rename"],
  "requiredValidation": [{"id": "unit", "argv": ["npm", "test", "--", "--runInBand"]}]
}
```

Validation commands are argv arrays, never implicitly interpreted shell strings. Optional relative `cwd` selects a subproject. A check's `timeoutMs` overrides the shared configuration timeout (default 300000 ms); both accept integers from 1 to 2147483647. Set longer check timeouts in the frozen contract when the repository needs them. The resolved timeout is recorded with each result. `optional: true` records a nonrequired check; at least one command must be required. Optional `inputs` declares what a check's outcome depends on; see [Declared inputs](#declared-inputs). Include formatter checks, build/type checks, affected tests, relevant integration checks, and locally available CI equivalents when repository evidence calls for them. The discovery command reports manifests, task runners, CI files, and package-script candidates; the host must resolve a concrete plan before `init`. No automatic dependency installation occurs. Manifest discovery uses bounded regular-file reads; relative symlinks may resolve only through included repository files. External, cyclic, special-file, or oversized targets stop with their path and reason before run allocation.

Every criterion needs evidence in every review report, referring to required validation IDs. Reviewers receive matching controller receipt summaries and explicit log references. They assess behavior and coverage and do not execute the contract's checks, builds, or test suites; the controller enforces successful execution separately. A missing criterion is invalid. An uncertain or unsatisfied criterion creates a required finding for ordinary triage. A justified `fixed` disposition records a separate acceptance resolution bound to that report, the exact source state, and successful validation executions. Convergence honors that resolution while retaining the original report. Unresolved concerns and rejected requirements still block; passed checks alone do not prove adequacy.

### Declared inputs

A check may declare `inputs`: a nonempty array of unique repository-relative paths, such as `{"id": "unit", "argv": ["npm", "test"], "inputs": ["src", "test", "package.json", "package-lock.json"]}`. A path names that file or everything beneath that directory; `["."]` names the whole included source. Inputs are literal paths from the repository root, not patterns and not relative to the check's `cwd`. An input that selects no included file (a glob, a misspelt or ignored path, a directory that does not exist yet) leaves the check without a digest, so it executes every time until every input selects something. Declare `inputs` only when the check's outcome depends on nothing else in the repository: not on other source paths, Git history, the index, or ignored and generated files. List configuration, lockfiles, fixtures, and shared code the command reads, not only the code it tests. When unsure, leave `inputs` out.

The controller records a digest of the content, type, and mode of every included file under the declared paths with each completed execution. After a repair, a check whose digest equals that of its latest completed execution is not executed again when that execution passed: the controller accepts the earlier result for the new source state, records a `validationReuse` binding with `basis: "declared-inputs"`, and emits a `validation-reused` event. The binding stands only while that execution remains the check's latest: any later execution of the check withdraws it, and returning to the bound source state does not restore it. Everything else runs as before:

- a check without `inputs`, and every prerequisite (prerequisites cannot declare `inputs`);
- a check whose latest execution failed, timed out, could not start, ran on other inputs, or was recorded while the source was changing or cleanup was pending (such a record carries no digest);
- a check whose `inputs` admission would reject, such as an empty list carried by a contract frozen before this field existed;
- every check after an accepted validation retry or an upstream landing, and each check triage marks `rerun`;
- a first execution.

An external edit accepted through source reconciliation does not by itself force execution: a check whose declared inputs the edit left unchanged, and that triage did not mark `rerun`, keeps its pass. This includes an edit accepted during a validation cycle: triage assesses the checks that cycle already completed, and a check it had not yet reached is reused when its inputs are unchanged since its latest pass, unless a retry or landing already requires it to run.

Reuse never crosses an upstream landing. A reused result keeps its original assignment ID, fingerprint, and logs; receipts supplied to reviewers mark it `reused` with `reuseBasis: "declared-inputs"` and report the fingerprint and content hash its command actually ran on, also after an isolated candidate's results are published under the checkout's new fingerprint. Reviewers are instructed to report a finding when such a check depends on a changed path outside its declared inputs, so an incomplete declaration is a reviewable defect in the contract rather than silent proof. The contract is frozen at initialization: correcting `inputs` needs a new run.

Initial triage lists unrun checks in `validationPending`. When there are no findings, return an empty `decisions` array so the controller can run those checks. Missing initial receipts alone do not require `execution-blocked` recovery. Actual unavailable capabilities, failed checks and unresolved acceptance concerns still follow their existing recovery and validation gates.

Discovery normalizes every invocation directory to the repository root, exactly as initialization does. Candidate `source` and `cwd` paths are always repository-relative, including when invoked inside a package. Each validation receipt records its actual execution directory, workspace, source root, validation mode, and sandbox.

When existing changes will be checkpointed, include an optional `baselineCommitMessage` in the task contract, written from that diff before initialization. See [commit messages](commits.md#commit-messages) for the subject/body format and repair-result field.

## Native assignments

At a native boundary, read [assignments.md](assignments.md), return the result matching the supplied `resultSchema`, submit it, and continue the same run. Reviewers receive only their own assignment in a fresh context. Honor its provider/model/effort settings. Triage and repair may run in the parent, subject to their assignment permissions.

Every assignment contains the selected `fixMode` and the full declarative policy pinned at initialization. Review and triage assess that policy while remaining read-only; only repair assignments authorize edits. The controller checks evidence structure, not the truth of a causal explanation. A mitigation's residual cause remains actionable or blocked. Resume keeps the saved mode and policy.

## Validation and waiting

By default all assignments use the actual checkout. Repair agents edit it directly; the controller records their attributed changes and runs the pinned validation commands there. It does not create or publish a source copy for direct repairs. Failed checkout candidates remain visible; there is no automatic rollback. Commands may write ignored build/cache outputs, but may not change source inputs or staged content. Include generated source changes in the repair. Only controller validation supplies required validation evidence; checks cannot be waived by triage or severity filtering. Missing dependencies are blockers, not installation permission.

The following candidate rules apply to both `workspaceEdits` and inline `edits`. Repair assignments record content-addressed candidates without touching the index. In per-round mode, the controller commits applied repairs before validating the published tip. Source repair recovery receives a failed candidate's patch and failure history and consumes another round; the bounded validation retry needs no source edit or repair round. With isolated validation and `--commit-mode none`, failed candidates stay outside the checkout. Per-round mode publishes the round before validating its committed tip in isolation. Returning the same file state or an earlier state records a no-progress or oscillation signal and returns to diagnosis with the failed proposal retained; it does not publish an oscillating inline proposal. See [stall recovery](recovery.md#stall-recovery). One explicit restoration path still stops: after an applied checkout candidate fails required validation, an explicitly proposed, causally attributed repair returning exactly to the original contents may consume a recovery round. It stops `BLOCKED` with code `RESTORED_ORIGINAL`, without further review or a claim of convergence or fresh validation of the restored state. Interruption preserves this restore-and-stop decision; concurrent source/index changes still stop application.

Use the shared [waiting policy](../../panel-review/references/waiting.md) for controller commands and native agents. On Claude Code, run the controller as [Claude Code host](../../panel-review/references/claude-code-host.md#review-fix-loop) describes; on Antigravity, follow [Antigravity host](../../panel-review/references/antigravity-host.md#review-fix-loop). Prefer `run`: it polls commands and validation in code until the next actionable boundary. Keep a yielded `run` process in the same long-lived tool execution, accumulating output there; if the outer execution yields too, resume that outer handle. Do not issue parallel `status`, `advance`, or another `run` merely to monitor it. After a completed single-step command returns `waiting: true`, continue with `run --run <same-run-path>` instead of repeated model-driven polling. A native review boundary exposes every prepared request in `assignments`; launch outstanding native reviewers together (`native: true`, `resultReceived: false`), reuse existing agent handles, and submit results by ID as they finish, then continue the same run. `assignment` remains the first pending request for compatibility. Never launch a second controller or start repairs while sibling reviews remain active. If the controller stops the wave, interrupt or await all outstanding native agent handles before starting another run; it can cancel owned external processes, but the host owns native agent lifetimes. Wait on the existing agents without repeated status polling.

Do not launch replacement work. Stop on `cleanupBlocked`; read [recovery.md](recovery.md) for uncertain execution, refused admission, unsupported capabilities, or application/cleanup obligations. Known completed validation failures enter diagnosis: triage can request one evidence-backed transient retry through [validationRetry](assignments.md), propose a counted repair of an in-scope cause, or mark an unrelated failure `blocked` and return its evidence to the parent. Uncertain execution is never replayed, even for optional checks. A terminal verdict does not waive pending cleanup or backup preservation.

Checkout changes during validation enter local triage after the command settles. The assignment includes `validationAssessment`; return `validationImpact` for each recorded check with evidence for reuse or rerun. The controller retains original results and records accepted applicability separately, then continues outstanding checks and fresh review. Receipt paths receive no automatic exemption. See [assignment results](assignments.md) for the conditional schema.

## Artifacts and handoff

Source drift during a concurrent review wave stops and settles all its jobs before repair. Outside that wave, continue the same run: at safe checkpoints it retains findings from completed assignments, reconciles file changes, and returns affected findings to local triage on current source. A triage assignment with `sourceChanges` accepts `needs-validation` for apparent fixes awaiting required checks. Historical reports never count as fresh acceptance. Read [source reconciliation](recovery.md#source-reconciliation) for overlapping repairs, limits, and cases that still stop publication.

Version-19 `run.json` is authoritative; it references immutable manifests, source blobs, assignments, reports, patches, logs, and backups, pins any configured execution boundary, and records deferrals by scope or value. `events.jsonl` and `validation.json` are projections. Keep the run for resume and diagnosis. Read [storage.md](storage.md) only for capacity, archival, or explicitly requested pruning; cleanup of settled workspaces does not authorize deleting the retained run.

Report the outcome succinctly and link the run directory. In `none` mode, re-staging guidance describes final working files; it does not authorize staging. Per-round mode reports the controller-owned commits and the exact final review range. For dirty submodules, perform any separately authorized staging in the owning repository, from the innermost submodule outward. Unresolved acceptance is reported in `outcome.acceptanceGaps` with criterion, originating report, and evidence. Resolve concerns in triage before the terminal decision; do not reset the run or commission another review to obtain a different vote. Previously terminal runs retain their verdict and require their original controller; this is not a migration or reopening command. A skipped optional check remains visible. A failed or skipped required check, a missing acceptance criterion, an incomplete reviewer quorum, or an unmatched fingerprint prevents `CONVERGED`.

Both `status` and the orchestration adapter include `deferredFindings`. Give the parent each verified `origin: "pre-existing"` defect with its stable key, title, path, severity, classification and evidence. Required checks blocked by pre-existing failures stay in `findings` with their classification and evidence. The parent can add the PR link and deduplicate by cause when filing separate tracker issues. Flag high and critical defects even when convergence succeeds. The controller never writes to a tracker.

For a settled successful combined candidate whose prerequisite has landed, see [upstream applicability reconciliation](upstream.md) for `reconcile-upstream --run <run> --receipt <receipt.json>`.
