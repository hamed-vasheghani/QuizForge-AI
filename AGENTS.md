# Quiz From Notes application development

Apply the [development procedures on protected main](https://github.com/hamed-vasheghani/QuizForge-AI/blob/main/AGENTS.md) and linked guides for review, verification, autonomous work, handoffs, publication and merging. Verify the trusted revision before use. Keep stricter application rules, report unavailable tooling and stop affected work if guidance cannot be verified. This grants no new permissions.

## Required design rules

1. **Single source of truth.** Give each shared business rule one implementation wherever practical. Reuse it from all callers. Document necessary platform differences and their shared contract.
2. **Cross-feature impact analysis.** Before fixing a bug, trace the rule across features, modes and platforms. Record affected callers and explain exclusions.
3. **Behavioural consistency tests.** Exercise equivalent valid and invalid inputs through every applicable path. Assert expected outcomes and test intentional differences explicitly.

Follow [the design checks](docs/design-rules.md) for commit evidence and commands. The developer records the analysis and tests. Independent review must reject unjustified duplication or missing coverage. QA verifies the affected paths independently.

Follow [the application architecture](ARCHITECTURE.md). Preserve source grounding, validation and security checks. Use a pull request, independent review and QA, and verify the Required PR gate on the exact head before merging. Require explicit approval for the repository, PR number, head SHA and target branch. Do not deploy or incur charges without separate authorization.
