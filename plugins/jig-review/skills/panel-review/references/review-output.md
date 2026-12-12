# Consolidated review output

Start with actionable findings (`Must fix`, then `Worth fixing`), ordered by fix risk/reward tier and then severity (`critical`, `high`, `medium`, `low`). Do not bury issues under a summary. When one or more findings stem from a deeper structural issue or architectural misalignment, open with a brief `Structural diagnosis` block right before the findings so readers see the shared root cause before individual symptoms.

```markdown
Structural diagnosis (omit when all findings are local):
- <deeper structural issue or architectural misalignment>
  Symptoms: <finding titles or locations>
  Why local patching compounds it: ...
  Recommended direction: ... (or cite `Input needed` if a design decision is required)
```

For each actionable finding (`Must fix` or `Worth fixing`), use:

```markdown
- [Must fix|Worth fixing] [severity] [file:line] Short issue title
  Source: <comma-separated reviewer names>
  Classification: <Newly introduced|Pre-existing> | <happy-path|level-1 failure condition|level-N failure condition|theoretical edge case> | <local|structural>
  Root cause / violated requirement: ...
  Why it matters: ...
  Kind: substantive defect | supporting obligation
  Recommendation: ...
```

List only the applicable source names in canonical order: `Claude`, `Codex`, `Cursor`, `Antigravity`. Use severities: `critical`, `high`, `medium`, `low`.

## Independent classification and structural diagnosis

Reviewers perform discovery-only static analysis without prescribing fixes. After resolving open questions and merging duplicate findings by root cause, the parent independently classifies every retained finding along four axes without inheriting reviewer labels uncritically:

- **Origin** (`origin`):
  - `Newly introduced` (`newly-introduced`) includes failures the change introduces, worsens, or exposes through a new caller, even in unchanged code. Cite the changed trigger or consequence.
  - `Pre-existing` (`pre-existing`) means the same failure was already reachable at the base. Assess fix value independently. A real bug may still be `Must fix` or `Worth fixing`. The [repair loop](../../review-fix-loop/references/assignments.md#triage-decisions) defers unrelated pre-existing defects by default without lowering their value.
- **Risk profile** (`riskProfile`):
  - `happy-path`: breaks normal, intended execution or an explicit task requirement.
  - `level-1 failure condition` (`level-1-failure`): triggered by a single realistic failure, invalid input, or common boundary condition.
  - `level-N failure condition` (`level-n-failure`): requires a compound chain of unusual failures or contrived preconditions.
  - `theoretical edge case` (`theoretical-edge-case`): speculative, practically unreachable under real usage/trust boundaries, or defensive hardening without a demonstrated failure path.
- **Fix risk/reward profile** (`valueProfile`):
  - `Must fix` (`must-fix`): clear defect, regression, or unmet requirement that blocks delivery.
  - `Worth fixing` (`worth-fixing`): real bug or meaningful risk with a clean, proportional fix value.
  - `Questionable` (`questionable`): uncertain practical impact, low likelihood, or non-trivial trade-offs; do not change code without an explicit choice.
  - `Diminishing returns` (`diminishing-returns`): marginal safety gain outweighed by code churn, defensive bloat, or maintenance complexity.
  - `Negative value` (`negative-value`): fixing would add net complexity, fragility, coupling, or risk worse than leaving the behavior alone.
- **Root-cause scope** (`rootCauseScope`):
  - `local`: the underlying design and boundary are sound; a straightforward local omission or mistake to fix at the owning boundary.
  - `structural`: a symptom of a deeper structural issue, wrong ownership boundary, leaky state representation, or architectural misalignment. Group findings that share the same structural root cause in `Structural diagnosis` so repairs realign the design instead of piling local band-aids onto bad architecture.

Synthesize `Recommendation` only after completing classification and structural diagnosis. Only `Must fix` and `Worth fixing` findings enter the saved handoff's actionable `findings` list, one-pass repairs, and `--log-to-beads` by default (unless the user explicitly selects a deferred item). List `Questionable`, `Diminishing returns`, and `Negative value` findings transparently in `Non-blocking / deferred findings` below—with concise rationale rather than speculative fix prescriptions—so nothing discovered by reviewers is hidden and the user can promote an item if desired. Never hide a genuine happy-path/level-1 defect or an unmet task requirement in a deferred tier to avoid work.

## Resolve questions before reporting

Investigate material questions from the task brief and reviewer reports before presenting the consolidated result. Use relevant repository contracts, callers, tests, configuration, history, and dependency implementations; consult authoritative external documentation when needed and permitted. For static-only requests, rely on source and existing evidence. Otherwise, the parent may use a focused read-only probe to settle behavior when permitted. Respect review scope, exclusions, and access limits. If a reviewer lacked the tools or evidence to answer a question, the parent investigates within its own authority. Do not pass researchable questions back to the user as unfinished review work.

Apply each answer to the affected finding, its classification, and any resulting recommendation: retain, revise, reclassify, or reject the finding as warranted, update severity and requirement coverage, and ground the recommendation in the established contract. Cite the answer's evidence in the finding or coverage entry. Recommendations must reflect what the research established; do not leave an obsolete conditional fix beside a resolved question. Preserve the original brief and frozen reports, and distinguish parent verification from independent reviewer attribution.

When a previous fix failed, explain what the new evidence changes in the proposed mechanism. Incorporate prior rejections, adjudications and researched answers as constraints on the suggested correction. State whether the evidence calls for a local repair, a different design, a prerequisite task, independent adjudication, or a human decision. Recommend only the smallest coherent route supported by evidence. Do not prescribe the same failed strategy with a new label, falsely mark a plausible defect disproved merely for being low severity, or weaken original acceptance to make the task finish; when a plausible finding has poor fix risk/reward, classify it honestly as `Questionable`, `Diminishing returns`, or `Negative value` instead. Preserve a judge's source/claim binding; changed code or material evidence requires reassessment.

Request user input only for a material decision, missing access, or unavailable evidence that investigation cannot settle. State what was checked, the specific input needed, the affected finding or requirement, and the recommended choice when supported. Keep dependent recommendations conditional and identify what the answer changes; continue independent review and any already-authorized repairs. An unanswered question is not evidence of a defect or permission to guess. Omit the input section when none is needed. A review-only request still ends with findings and suggested fixes for actionable items; applying them requires repair authorization.

## Report sections

After actionable findings, add:

```markdown
Non-blocking / deferred findings (omit when none):
- [Questionable|Diminishing returns|Negative value] [severity] [file:line] Short issue title
  Source: <comma-separated reviewer names>
  Classification: <Newly introduced|Pre-existing> | <happy-path|level-1 failure condition|level-N failure condition|theoretical edge case> | <local|structural>
  Why deferred: <concise risk/reward rationale; excluded from default repairs, handoff action list, and Beads unless selected>

Requirement coverage:
- <requirement ID>: satisfied|unmet|uncertain — evidence or limitation

Input needed (omit when none):
- <specific decision or unavailable evidence> — checked: ...; affects: ...; recommended choice and reason, if supported: ...

Test gaps:
- ...

Review notes:
- Reviewers requested: <comma-separated reviewer names>
- Scope: working-tree|branch (committed only)|branch (including working tree)
- <selected reviewer> review: completed|failed|timed out|not started
- <completed reviewer> evidence coverage: complete|reviewer-attested|limited — <missing pages or capture limitations when limited>
- <Claude|Codex> launcher: none|auto|named home
- Claude file access: restricted|host
- Claude config: default|custom
- Antigravity shell: none|sandbox
- Antigravity limits: user's global Antigravity customizations loaded; run kept in local Antigravity conversation history
- Scope fingerprint: verified|changed|not verified
- Tracked paths differing from index: <exact count>; none|<comma-separated returned paths>; complete|capped
- Untracked paths absent from index: <exact count>; none|<comma-separated returned paths>; complete|capped
- Dirty submodules: <exact count>; none|<comma-separated returned paths>; complete|capped
- Excluded paths: none|<comma-separated normalized paths>
- .reviewignore source: none|<commit-oid>:.reviewignore
```

Include all three index-state lines for branch scope with `--include-working-tree`, using `workingTreePathsDifferingFromIndex`, `workingTreePathsAbsentFromIndex`, and `dirtySubmodulePaths` from the final matching fingerprint capture. Show each exact `Count`; if a `Truncated` field is true, label the displayed paths as a capped subset. If `pathInventoryComplete` is false, label the staging guidance incomplete and state whether truncation, fingerprint issues, or both caused it. The lists include nested paths; perform each add or re-stage in the repository that owns the path, working from the innermost submodule outward. Ordinary UTF-8 paths appear literally. `raw-path:<hex>` identifies non-UTF-8 bytes, while `utf8-path:<hex>` disambiguates a valid UTF-8 path containing a segment beginning with either reserved tag; tagged values are display identifiers, not literal shell paths. For each nonzero inventory, tell the user the corresponding action: re-stage tracked paths, add intended untracked paths, or commit changes inside each dirty submodule before staging its parent gitlink. With complete zero-count inventories, omit staging advice and the committing warning. When any count is nonzero, state that committing the current index can record code different from the reviewed final working files, and that committed or staged defects superseded by later working changes may therefore remain. Always include the exclusion and policy-source lines, even when neither is active. Include the Claude file-access and config lines when Claude was selected; report whether a custom config was used without exposing its filesystem path. If `host` was selected, explicitly disclose that Claude's read-only file tools were not confined to the reviewed repository. Include the Antigravity shell line when Antigravity was selected and the Antigravity limits line when it ran. Include one status line for each selected reviewer. For a failure, append one sanitized key message. Include one evidence-coverage line for each completed reviewer: copy `reviewer-attested` or `limited` from the adapter's `Evidence coverage` summary together with its missing pages and capture limitations, and use `complete` for an external report that carries no such summary or a native review that reported no coverage limitation. Include a launcher line for each selected Claude reviewer and each Codex reviewer on the CLI runtime; write `named home` for a `home:NAME` launcher without printing the name or any path. If there are no actionable (`Must fix` or `Worth fixing`) findings, say `No actionable findings from the completed reviewer pass(es).` and still show any `Non-blocking / deferred findings`, residual test gaps, and review limitations in `Review notes`.

## Merging Rules

- Deduplicate by root cause, and inspect across findings for shared structural issues or architectural misalignment before writing recommendations. Preserve a plausible single-reviewer finding rather than discarding it silently; when severities disagree, use the stronger evidence-supported severity, and let the independent `Fix risk/reward` classification determine whether it is actionable or deferred.
- Retain the trigger, violated requirement, responsible boundary, and consequence. Recommendations address the responsible layer and required callers without turning a local defect into a redesign or compounding bad architecture with local symptom guards. Preserve counterevidence and uncertainty.
- Separate substantive defects, supporting obligations, and optional suggestions. An actionable test gap names the unproved behavior, a plausible surviving regression, and why equivalent coverage is absent; missing coverage alone does not establish broken behavior or justify a higher severity.
- Include a reviewer in `Source` only when that reviewer's frozen report independently identifies the same defect.
- Parent-side verification, independent classification, and structural synthesis do not add another source.
- Do not add new findings during merging. The parent is an orchestrator and adjudicator, not another reviewer.
- Include a single-reviewer finding only when it remains plausible; state material uncertainty in `Why it matters` (or `Why deferred`).
- Do not include style preferences, broad refactor suggestions, or speculative concerns without a concrete failure mode; when a reviewer still raises a theoretical edge case, classify it honestly under `Non-blocking / deferred findings` rather than expanding repair scope.
- Do not paste raw reports in full. Summarize and normalize findings into the consolidated format.
