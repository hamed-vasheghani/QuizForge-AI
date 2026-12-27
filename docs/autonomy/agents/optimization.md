# Autonomous repository optimization

Before starting a pilot, follow the [preparation and recovery rules](recovery.md) and the [supervised run procedure](../supervised-merge.md). For each task, use the [review evidence requirements](review.md).

## Classify the backlog

For autonomous repository optimization, classify every backlog item as
`actionable`, `awaiting_approval`, `blocked`, `completed`, or `rejected`.
The orchestrator maps the stages `ready`, `selected`,
`baseline_established`, `implementing`, `implemented`, `tests_passed`,
`reviewed`, `qa_passed`, and `quality_security_passed` to `actionable`.
`awaiting_approval`, `blocked`, and `rejected` map directly. `validated` maps
to `completed`. Preserve evidence and blocker records when changing stage or
classification. Do not repeat an investigation of the same blocker without
distinct new evidence.

## Global Optimization Exhaustion Rule

Before declaring the repository exhausted, record complete audits of
performance, memory, CPU, code quality, security, reliability, Local AI, quiz
generation, backend, grading, frontend UX, desktop UX, tests, and GitHub Actions
efficiency. An audit missing any dimension is invalid. Every audit must also
include evidence-backed findings from Reviewer, QA, Security/Privacy, AI
Quality, Performance Efficiency, UI/UX, Release Reliability, and Data
Integrity. Missing role evidence or a role finding blocked by unavailable
evidence keeps the gate `BLOCKED`. Do not infer a clean result. An
`OPTIMIZATION_EXHAUSTED` gate requires two consecutive complete clean audits,
no actionable work, and no credible specialist improvement assessment. A
credible assessment or newly actionable task resumes the loop and clears the
exhaustion gate. Tasks awaiting required approval count as blocked for
selection. Release one only through an explicit approval-evidence transition.
Never infer or generate approval. Temporary blockers set the affected task to `blocked`. They do not
count as repository exhaustion, and the Coordinator must select another
independent actionable task when one exists.

## Stop and restart conditions

Budget limits and critical security or correctness concerns are immediate
`STOPPED` conditions. Missing required approval immediately sets `BLOCKED` with
an approval reason. Reaching the ten-cycle pilot cap also persists `STOPPED`
with a budget reason. Start a new explicitly bounded pilot to replenish that
budget. `STOPPED` is sticky across ordinary audits. Security/correctness stops
require explicit remediation evidence, safe-scope review, and independent
Reviewer, QA, and Security evidence (plus AI Quality evidence for correctness)
through the release transition. Record the stop or blocker and
preserve the checkpoint. Follow the [merge rules](merging.md) for every merge decision. Do not deploy, spend money, or
perform destructive actions. Keep specialist concurrency at three or fewer.

## Evidence and reporting

Each cycle must retain baseline and result evidence, focused test results,
independent Reviewer and QA assessments, quality and security assessments,
and the benchmark interpretation. The final report must state completed,
rejected, blocked, awaiting-approval, and actionable counts. Cite evidence and
tests. Identify stop reasons and give concrete restart criteria. Do not claim
exhaustion after one clean audit or while independent actionable work remains.
Use the [optimization report template](../optimization-report-template.md) for the durable report
shape. Persist `OPTIMIZATION_EXHAUSTED` only through the orchestrator's complete
audit gate. Two arbitrary status calls or incomplete audit references do not
establish exhaustion.

Keep run authorization, resource/task limits, attempted/completed/rejected/blocked tasks, PRs, exact heads and merge SHAs, tests/reviews/CI, benchmark results, resource use, revocations, and stops in the version-controlled checkpoint/report. After the run, provide one consolidated report. Do not require the user to follow routine intermediate steps.

See the [supervised merge guide](../supervised-merge.md) for start, monitoring, revocation and reporting. Verify the [Local Qwen prerequisites](checkpoints.md#local-qwen-pilot-prerequisite) before any real pilot for this feature.
