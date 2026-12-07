# Completed review handoff

Read after adjudicating a completed review, or when the user authorizes repairing its findings. This artifact lets the controller reuse discovery while retaining guarded repairs, validation, and fresh post-repair reviews.

Keep the shared brief, its pinned hash, the final matching complete scope capture, and the frozen reviewer reports in the run's private artifact directory outside the checkout; create one with `mktemp -d` if the run has none. Write `review.json` there with only `reviewers` and `findings`:

```json
{
  "reviewers": [
    {"name": "Claude", "status": "completed", "coverage": "complete", "limitations": [], "report": "The original frozen report text"},
    {"name": "Codex", "status": "not started", "coverage": "none", "limitations": ["Host agent limit"], "report": ""}
  ],
  "findings": [
    {"key": "stable-causal-key", "path": "src/example.js", "severity": "low", "title": "Verified issue", "evidence": "Trigger, cause, consequence, counterevidence, and proposed correction", "sources": ["Claude"]}
  ]
}
```

Use actual selected reviewer outcomes and exact independent attribution; the example is not a provider selection rule. Status is `completed`, `failed`, `timed out`, or `not started`. Coverage is `complete`, `limited`, `reviewer-attested`, or `none`; non-completed reviewers use `none`. Take `limited` and `reviewer-attested` from the adapter's `Evidence coverage` summary; a completed adapter report without one reviewed complete inline evidence and is `complete`. Keep omissions and uncertainty in `limitations`, and preserve each completed report verbatim in `report`. Import only final actionable findings, with repository-relative file paths, stable keys, and canonical severities. An empty findings list is valid. Do not invent a report, fingerprint, brief, source attribution, or completed review to fill the schema.

Include researched answers, their sources, and the resulting suggested correction in each affected finding's `evidence`. Preserve any remaining decision dependency and its effect on the recommendation. These are parent adjudication notes; do not rewrite the frozen reports or original brief, or add a reviewer to `sources` for parent research. When repairs are authorized, carry the established answers and remaining decision boundaries into the repair contract so triage can use the updated recommendations without repeating settled research.

For findings with prior repair or adjudication history, retain the evidence references, failed causal approaches, applicable verdict binding and proposed recovery route in `evidence`. The suggested fix must use the researched answers and explain any changed strategy. A prerequisite or parked question remains outstanding against the original acceptance contract; it cannot be reported as a completed fix. This handoff is a recommendation until repairs are requested, and never authorizes tracker mutation by itself.

Create the handoff after the final scope and brief checks:

```sh
node <panel-review>/scripts/review-handoff.mjs --capture <artifacts>/capture.json --brief <artifacts>/brief.json --brief-hash <pinned-hash> --review <artifacts>/review.json --output <artifacts>/handoff.json
```

The helper validates the evidence envelope, rechecks the reviewed scope, and creates a new file outside the checkout without overwriting an existing artifact. It requires at least one completed reviewer, rejects attributed findings from failed reviewers or excluded paths, and bounds the artifact to 4 MiB. Hashes detect accidental changes; they do not authenticate a model's claims or establish review quality. Artifact failure must be reported as unavailable handoff evidence; it does not authorize restarting reviewers or fabricating success.

On “ok address” or equivalent repair authorization, use the sibling review-fix-loop's `init --from-review` entry with the saved artifact and a concrete repair/validation contract. Read its [controller interface](../../review-fix-loop/references/controller.md). An active loop must be resumed, not reinitialized. User-requested one-pass repairs still use the entry point's one-pass section.

Use the user's original checkout as `--cwd`, not the artifact directory or a newly created review worktree. Verify that the handoff's `payload.capture.repoRoot` identifies that checkout. A handoff or existing run pointing elsewhere does not authorize moving repairs there: report the mismatch before editing and reconcile it without rewriting the recorded root or replaying patches blindly.

The controller checks the original repository, scope, base, exclusions, source, and index, then imports findings as unresolved evidence for local triage. It does not repeat discovery. Committed-only branch evidence must still match a clean checkout; the repair run then pins branch scope including working-tree changes. Imported reports never count toward fresh terminal review quorum or acceptance of the repaired files. Partial reviewer coverage remains partial.

For an older review without an artifact, build one only from the retained frozen reports, brief, and matching scope capture. If those are missing or stale, explain exactly what cannot be reused. Reconcile affected findings and scope explicitly; do not silently launch a fresh full review, edit controller state, or fabricate assignments to bypass admission.

New handoffs use version 2 and capture content applicability separately from exact Git fingerprints: tree, fixed comparison base/policy, exclusions, brief hash, coverage and reviewer identity. Version 1 handoffs remain readable. Reports stay frozen. Applicability metadata describes discovery coverage; it does not make imported reports terminal reviews or waive the loop’s quorum.

For Cursor, retain the adapter header and take its identity model from `cursor-meta.json`. Preserve unconfined status and any coverage limitations in the handoff. For each reviewer, include an optional `identity` object with known `model`, `effort`, `runtime`, `toolVersion` and `assignmentId` strings from the actual launch/report. Omitted identity metadata remains unknown; do not invent a default version or infer unchanged tools from a provider name.
