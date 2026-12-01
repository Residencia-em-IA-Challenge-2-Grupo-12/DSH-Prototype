# Repository Working Rules

Before starting or resuming repository work:
1. Read [docs/STATUS.md](docs/STATUS.md) for the current baseline, undated priority queue, and active/parked branches.
2. Read [.github/CONTRIBUTING.md](.github/CONTRIBUTING.md) for issue/Project handoff, product scope guard, evidence, and decision-gate requirements.
3. Before changing a PR base, integrating branches, or proposing supersession, read [.github/STACKED_PRS.md](.github/STACKED_PRS.md).
4. Follow the exploration stop-rule: autonomous spikes run one bounded pass (hypothesis → inspectable check → uncertainty reduced) and pause before stacking additional synthetic layers unless unblocking a `Now` priority.

## Work in progress and verification

- **Hard WIP cap:** At most one active engineering PR and one bounded spike may be in flight. List open PRs and unpushed branches before starting new work; decide whether to merge, rebase, or abandon existing work first.
- Never mark an issue `In review` without a pushed branch/PR or durable repository artifact. Never link `/tmp/*` paths in issues.
- **Mandatory cross-family verification:** No self-certified merges or `"Met"` experiment handoffs. Follow [.agents/skills/cross-family-loop/SKILL.md](.agents/skills/cross-family-loop/SKILL.md) and [.agents/skills/design-council/SKILL.md](.agents/skills/design-council/SKILL.md), including 2-Family Mode when Claude is unavailable.

## Experiments and reporting

- Do not build hand-maintained bilingual regex NLP prose oracles. Put hard gates on structured schemas, tool contracts, calendar state, and deterministic planner outputs.
- Whenever a deterministic verifier or post-processor sits downstream of an LLM, run a Null-Model / Deterministic Ablation and an out-of-template natural-phrasing check. Report raw model fields separately from post-processed outputs.
- Never store mutable state or spend ledgers inside `.git/`.
- Open post-run handoffs with `Executed: X/Y | Model/checkpoint served: <id> | Branch/PR state: <state>`.
