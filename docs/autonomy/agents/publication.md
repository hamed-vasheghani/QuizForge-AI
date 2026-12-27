# Publication and CI verification

## Before publishing

Before pushing a commit or opening/updating a PR, inspect the exact workflows GitHub will run for that event, ref, and changed paths, including downstream `workflow_run` behavior. Identify any model downloads or inference, benchmarks, diagnostics, paid resource use, deployment, or other external effects. Bind this inspection to the exact workflow-file and relevant ref SHAs. Immediately before each publication action, re-fetch those refs and workflow revisions. If they changed, stop and repeat the side-effect review.

If a matching workflow could cause an effect outside the user's explicitly authorized scope, do not publish until the effect is explicitly authorized or a reviewed safe path prevents it. The absence of an explicit prohibition is not authorization. Do not rely on canceling a run after publication. Cancellation cannot undo work that already started.

## After publishing

After authorized publication, track runs associated with the exact commit and their downstream `workflow_run` descendants, retries, and subsequent attempts until all matching runs are terminal. Report every side effect that began, even if canceled. Never manually dispatch a workflow unless separately authorized.

## Verify CI against the intended PR

| Policy | Requirement |
| --- | --- |
| Trigger inspection <!--policy:triggers--> | Event, activity types, branch filters, path filters, label filters |
| Required PR gate evidence <!--policy:gate--> | Completed GitHub Actions run, intended PR, current head SHA, current check context |

Before recommending a CI verification procedure, inspect the exact workflow revision GitHub will use. Record the evidence above, current base/head refs and SHAs, and downstream `workflow_run` or `pull_request_target` behavior. A base retarget emits an `edited` PR event. Do not assume it triggers CI. Never substitute `workflow_dispatch` for a PR-associated required check. After restoring or changing a stacked base, re-fetch the checks and confirm the Required PR gate remains visible and applicable. Verify the actual run and its association on GitHub. Static workflow inspection or a local policy test cannot establish execution.

Develop from the latest validated integration state. When an earlier PR merges, reconcile dependent PR bases and resolve ordinary conflicts within authorized scope, preserving both sides' safeguards. Rerun the affected tests and exact-head CI. Group related tasks into fewer PRs only when that reduces integration risk and keeps review evidence clear.

Use the [merge rules](merging.md) to assess readiness and authority separately.
