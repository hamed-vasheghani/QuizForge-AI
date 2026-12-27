# Integration checkpoints

## Continue authorized work

Use `docs/autonomy/integration-checkpoint.json` and `scripts/autonomy/integration-coordinator.cjs` for extended autonomous work that tracks dependencies or needs to resume across sessions. Routine multi-step work needs no formal checkpoint.

After each completed or blocked task, call the atomic `transitionAndSave` transition and continue with its next eligible authorized task. A blocked merge must not stall independent safe work. Follow the [merge authorization rules](merging.md) for each merge. Checkpoint entries never grant permission.

## Verify historical dependencies

| Policy | Requirement |
| --- | --- |
| Autonomy bridge runtime <!--policy:runtime--> | Active session only |
| Checkpoint records <!--policy:records--> | Audit claims only |
| Refresh on each historical resume <!--policy:resume--> | Pinned graph, scoped historical merge facts |
| Historical continuation <!--policy:continuation--> | Read-only, no replay of old approval |
| History proves user approval <!--policy:proof--> | No |
| History authorizes a new merge <!--policy:authorize--> | No |

Checkpoint task completion, approval, merge SHA, events, and evidence references are audit claims and never establish a GitHub merge. Historical-only dependency continuation may use only the Coordinator's explicit `resumeWithTrustedGitHub` or `transitionAndSaveWithTrustedGitHub` path. That path must verify the process-pinned canonical graph at the exact protected `main` revision and re-fetch the scoped historical PR, merge-commit, parent, and ancestry facts on every session/transition. It fails closed if graph identity, protected `main`, evidence, or scope cannot be verified. This read-only historical proof may release ordinary dependent tasks, but does not prove current ruleset bypass actors, Required PR gate configuration, user approval, or any authority to write to GitHub.

Without a trusted GitHub verification provider, the scheduler blocks pending merge tasks from starting and treats identifiable merge-shaped completion claims and their dependency descendants as unsatisfied. These records remain audit data, while independent tasks may continue. Only historical dependencies in the pinned graph qualify. Verify dependencies outside the pinned graph separately against live evidence and user authorization in the active conversation. Block the affected dependency if verification fails. Only an authenticated canonical task source or host verifier can detect a complete rewrite that removes all merge markers and alters the dependency graph.

## Stop and resume

Stop when the objective completes, a required approval or genuine blocker remains with no independent work, the explicit selection/retry budget is reached, or the Codex session ends. Save a resume checkpoint and state plainly that no work continues after session termination unless an authorized background runner exists.

## Local Qwen pilot prerequisite

Only the Local Qwen optimization pilot requires this step. Before starting it, verify the complete historical integration chain recorded in `historicalMerges` in the [pinned task graph](../integration-task-graph.json), including every transitive dependency. Confirm integration on protected `main` and successful validation of the optimization checkpoint archive changes and their prerequisites. If any dependency, trusted merge evidence, or validation is missing or ambiguous, keep the pilot blocked. Follow the [pilot start requirements](recovery.md) separately.

For a new merge decision, follow the [live merge checks](merging.md).
