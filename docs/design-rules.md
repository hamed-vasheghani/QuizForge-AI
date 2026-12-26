# Applying the three design rules

Before changing behaviour, find the owner and trace each caller. For a quiz bug, consider standalone and Mixed generation, page-based and targeted Practice Weak Areas, local and hosted generation, and grading on each supported client. Record which paths share the rule, where inputs are transformed and why any path differs. Check only features present on the branch.

Reuse the owner's implementation. If platforms cannot share code, give the adapters the same contract and run equivalent cases on both sides. For a bug, reproduce it at the affected entry points, include an invalid near miss and verify the expected result in each mode. Two paths can agree and both be wrong.

## Evidence for product changes

When a PR changes backend Python or JavaScript/TypeScript in `frontend/src` or `desktop/src`, put these three lines in the **latest commit message**. Adapt this example to the actual change. Use comma-separated repository paths where multiple owners or tests apply.

```text
Rule-owner: backend/quiz_validation.py
Feature-impact: Mixed, Short Answer
Consistency-tests: scripts/ci/test_quiz_consistency.py
```

For one affected feature, explain the boundary, for example `Feature-impact: Only PDF export because no other caller uses the PDF layout`. Discuss exclusions and test results in the PR. On updates, refresh the evidence in the new head commit. A follow-up commit can supply missing evidence without rewriting history.

CI checks the PR diff from the merge base, including deletions and renames. Docs, tests, CI and backend scripts alone need no message fields. Owner and test paths must be regular files tracked at the PR head. Use `test_*.py`, `*.test.*` or `*.spec.*` tests. The fields are data. CI never runs a command supplied in a message.

## Verification

Run these from the repository root with Python 3.11 or newer and Node 22.18 or newer.

```sh
python3 -B scripts/ci/check_design_rules.py
python3 -B -m unittest -v scripts.ci.test_design_rules scripts.ci.test_quiz_consistency
node --experimental-strip-types --test scripts/ci/quiz_consistency.test.mjs
```

To check the committed evidence locally, set `BASE_SHA` and `HEAD_SHA` to the full PR commit IDs and `GITHUB_EVENT_NAME=pull_request` for the first command.

The CI changes job feeds the Required PR gate. It checks that quiz validation, concept matching and answer normalization have one backend owner, catches same-name definitions and copied function bodies, and checks that generation calls the shared validator. Offline tests exercise actual Mixed and standalone short-answer validation, including incomplete answers and invalid source pages. The client grader runs the same complete and incomplete concept cases from `scripts/ci/quiz_consistency.json`. Grading can still allow learner-specific typos that would be inappropriate in a generated answer key.

Reviewers must still verify that the impact list is complete, the owners are relevant and the cited tests actually cover the changed paths. Reject unrelated evidence, reworded copies of a rule or untested behaviour differences. Extend the executable checks when a new shared rule needs protection. Keep these instructions and checks aligned on `main` and `application/production`.
