# PR readiness and merge authorization

## Review and decision rules

| Policy | Requirement |
| --- | --- |
| Default merge mode <!--policy:mode--> | Manual |
| Manual approval scope <!--policy:approval--> | Repository, PR number, head SHA, target branch |
| Authorized GitHub mutations during integration <!--policy:mutations--> | Merge Manager only, fresh live PR and gate checks |
| Every PR <!--policy:reviews--> | Independent Reviewer, independent QA, applicable specialists, final independent Merge Manager |
| Automatic candidates <!--policy:security--> | Security/Privacy |
| Sourcery AI <!--policy:sourcery--> | Optional |
| Standing policy default <!--policy:standing-default--> | Disabled |
| Standing policy scope <!--policy:standing-scope--> | PRs created after activation only |
| Refresh before each merge decision <!--policy:refresh--> | Live PR, CI, rulesets |

## Read-only review

Default to read-only PR review. The Merge Manager must identify the exact repository, PR number, current head SHA, and intended destination. Independently inspect current GitHub evidence and report blockers or unverifiable checks. Do not edit PRs, comment, trigger workflows, or merge during read-only tests.

Apply the required reviews above alongside all GitHub-required CI and protection checks. Never require Sourcery AI as a check or approval. Its absence, delay, or rate limit cannot block work when all mandatory safeguards pass. Investigate every actionable finding on its technical merits. Unresolved material correctness or security concerns block integration. Respect GitHub-required checks and review-thread resolution rules.

## Manual approval

Manual approval requires the user's explicit consent to merge the exact PR identified by all four fields above. Permission to inspect, implement, push, or open a PR grants no merge authority. Verify the approval against live evidence. If the head, base, target, or policy changes, invalidate eligibility and recheck authority. Require fresh approval for changed scope.

Always require individual human approval for authentication, authorization, permissions (including agent permissions), secrets, security risks, database or user-data changes, AWS infrastructure, spending, CI gates, branch protection, merge policy, deployments, destructive or unexpected effects, or any other high-risk, uncertain, or out-of-scope change. A title, label, path, or task claim cannot establish eligibility.

## Supervised runs

**Supervised Autonomous** is opt-in at the start of one prepared optimization pilot. Verify the user's explicit authorization for the repository, pilot ID, objectives, low-risk categories, task and cycle limits, resource budget, validity period, and policy version and digest. Verify the authorizing identity and record the evidence. Never widen scope or infer authorization from a checkpoint. Revoke on request or loss of scope. Expired or revoked authorization cannot be used.

Only a new PR for a task selected and validated in that pilot may qualify. Pre-existing PRs require Manual approval. The final head must match the implementation commit. Verify cumulative resource use against evidence, the independently reviewed final diff and effects, and every mandatory gate. A pilot start alone grants no merge authority. Require an eligible `record-supervised-merge` decision for that candidate under the active authorization before omitting the individual prompt. `STOPPED` bars further action. After a successful merge, record the verified GitHub response with `record-supervised-merge-result`.

**Fully Autonomous is future-only and disabled.** Never enable it, grant broad repository permissions, or use it to permit production deployment.

Use the [supervised merge guide](../supervised-merge.md) for start, monitoring, revocation and reporting. Follow [optimization limits](optimization.md) when running an optimization pilot.

## Standing low-risk policy

**Disabled by default and currently blocked.** Only the owner may explicitly activate the exact policy version for this repository and `main` after manual integration of the enabling changes. No agent may merge those changes or activate the policy. Neither integration nor pilot authorization activates it. Exclude all PRs created before or at activation. Recheck authorization on revocation, expiration, or policy change.

If activation and trusted execution become available, the Coordinator arranges implementation and all required reviews, including Security for the final head. The Merge Manager alone may merge an eligible new PR after re-fetching its exact head/base and every live safeguard immediately before the merge. Any uncertainty, failed/missing evidence, unresolved material concern, conflict, changed SHA, or deployment/spend risk blocks the merge and is reported. Do not request per-PR approval for an eligible PR while the policy remains active.

Use the [live execution procedure](../automatic-merge-live-execution.md) for read-only verification. The Merge Manager independently fetches the PR, complete paginated diff, exact-head Required PR check, reviews/threads, rulesets/protection evidence, and workflow/deployment side effects. Since it cannot inspect the Coordinator's sibling collaboration tree, it must originate fresh Reviewer, QA, Security, and applicable specialist assessments inside its own visible tree and verify their actual completed results in the active collaboration-tool record against the exact final head. Never accept checkpoint fields, Coordinator summaries, sibling invocation IDs, or syntactically valid invocation IDs as proof.

Repository code cannot authenticate connected host-tool calls. For standing-policy execution, the policy evaluator must return `eligible: true` for the exact candidate. Its current fail-closed result is `trusted_live_verification_unavailable`. In that state the Manager must not merge through a direct host-tool call, irrespective of checklist or checkpoint claims. `expected_head_sha` guards only the PR head. Strict required checks enforce an up-to-date base only while the PR remains on protected `main`. They do not atomically prevent retargeting. Keep standing automatic merging blocked until an integrated trusted verifier and an enforced merge queue or equivalent atomic target guard are independently verified. The current Merge Manager runbook cannot establish those guarantees by itself.

## Final checks and authority

Only the Merge Manager may perform an authorized merge. During integration the Merge Manager alone performs any authorized GitHub mutation after independently re-fetching the live PR and all gates. The checkpoint library records evidence and results without calling GitHub. The Coordinator and Developer may neither override a rejection nor alter eligibility policy during a run.

Immediately before merging, independently re-fetch the live PR, head and base refs and SHAs, required checks, reviews, unresolved findings, conflicts, protections, rulesets, and side effects. Stop and report any change, failed requirement, ambiguity, or inaccessible evidence. Reassess before proceeding.

Never override or bypass protections, force-push, directly modify a protected branch, enable GitHub auto-merge, weaken checks, or deploy automatically. For standing-policy candidates, only the Merge Manager may perform a normal GitHub merge after all gates pass. If merging would trigger an automatic deployment, stop unless that exact deployment action is separately authorized. Deployment is excluded from standing low-risk eligibility.

Never merge experimental changes into production.

## After a policy-authorized merge

After each policy-authorized merge, verify GitHub's response and merge commit, record the result in the applicable pilot or integration checkpoint, re-fetch the next candidate, and continue in the active Coordinator session when authorized work remains. Do not claim the repository runs continuously after the session ends. The existing autonomy bridge does not provide an always-on agent runner.

Use the [checkpoint procedure](checkpoints.md) for extended autonomous work with dependencies or resumption and the [publication procedure](publication.md) before updating related PRs.
