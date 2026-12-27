# Independent review and evidence

## Match the review to the risk

The Coordinator can verify a small local-only prose or formatting fix directly under the narrow exception in AGENTS.md. If it becomes a PR, the Reviewer must inspect the actual diff and QA must independently verify the output or focused check. Keep the evidence brief and apply every PR safeguard.

For standard changes, inspect the affected workflow below. For high-risk changes, also verify failure containment, reversibility, and relevant specialist evidence. Document unresolved risks and block integration until the required safeguards pass.

## Review the affected workflow

For meaningful changes, require risk-based review of the complete affected workflow, including cross-file and cross-service contracts, proxy/server/application limits, configuration behavior, data flow and validation boundaries, error propagation, related PR interactions, regression exposure, and architecture. Individually correct files or green CI alone do not establish readiness.

For meaningful code changes, the existing Reviewer must inspect architecture as well as behavior. Check module responsibility, encapsulation, separation of concerns, cohesion/coupling, complexity, testability, and dependency boundaries. Treat only concrete maintenance, correctness, or testability risks as findings. Do not request style-only changes or split files based on line count. Record severity, exact location, impact, and a practical recommendation for each significant finding.

Include the architecture rubric in the existing Reviewer profile and use it automatically for meaningful code reviews. Do not create an additional Reviewer role or allow Reviewer to implement its findings.

Reviewer may nominate evidence-backed technical-debt tasks in directly related code when a concrete maintenance, correctness, or testability risk is demonstrated. Prioritize by expected impact and do not create work from subjective preferences.

## Verify the evidence

| Policy | Requirement |
| --- | --- |
| Invocation evidence <!--policy:invocation--> | Active collaboration-tool record, target commit SHA, completed result |
| Checkpoint assertions alone <!--policy:checkpoint--> | Insufficient |

Reviewer and QA are independent, read-only roles. The implementer does not approve their own work. Report disagreements and unresolved findings to the user.

Preserve evidence of actual specialist invocations separately from assessment/checkpoint assertions. For each required review, record the actual agent task/thread reference, target commit SHA, completion state, and output/evidence references. The orchestrator stores these references separately and binds them to the implementation commit, but does not authenticate that a thread actually ran. The Coordinator must verify the trace. A `passed: true` field or PR text without a traceable completed invocation is not evidence the agent ran. Keep the review pending and do not validate the task.

Maintain a review-finding ledger per optimization task. Include finding ID, specialist role, severity, exact location, impact, recommendation, status (`open`, `resolved`, or `accepted` with rationale), and resolution evidence. Do not mark a task fully validated while a material finding is open, unsupportedly accepted, or awaiting a required assessment. A pending AI Quality (or other required specialist) assessment must remain pending, never be reported as passed.

Before reporting a PR ready, reconcile its description with exact-head CI, current review findings, and completed specialist assessments. Update or flag stale/conflicting claims. Do not imply local verification if only CI ran or vice versa.

For PR readiness, apply the [required assessments and integration rules](merging.md).
