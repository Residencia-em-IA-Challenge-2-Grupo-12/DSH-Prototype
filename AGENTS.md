# Repository Working Rules

Before starting or resuming repository work:
1. Read [docs/STATUS.md](docs/STATUS.md) for the current baseline, undated priority queue, and active/parked branches.
2. Read [.github/CONTRIBUTING.md](.github/CONTRIBUTING.md) for issue/Project handoff, product scope guard, evidence, and decision-gate requirements.
3. Before changing a PR base, integrating branches, or proposing supersession, read [.github/STACKED_PRS.md](.github/STACKED_PRS.md).
4. Follow the exploration stop-rule: autonomous spikes run one bounded pass (hypothesis → inspectable check → uncertainty reduced) and pause before stacking additional synthetic layers unless unblocking a `Now` priority.

## Recommended Workflow Defaults (Suggest Proactively, Do Not Force)

- **Control Tower delegation:** Suggest [.agents/skills/codex-control-tower/SKILL.md](.agents/skills/codex-control-tower/SKILL.md) by default for multi-file builds, test-fix loops, and live-API harnesses (`codex`/`gpt-6.2-sol` in isolated worktrees), keeping localized review fixes (`<30` lines) in the main thread unless the user prefers direct edits.
- **Forensic recovery:** Suggest [.agents/skills/agent-work-audit/SKILL.md](.agents/skills/agent-work-audit/SKILL.md) before resuming unclear prior agent branches, worktrees, or unverified experiment outputs.
- **Councils & cross-family audits:** Proactively suggest [.agents/skills/design-council/SKILL.md](.agents/skills/design-council/SKILL.md) for risky architecture/experiment framing and [.agents/skills/cross-family-loop/SKILL.md](.agents/skills/cross-family-loop/SKILL.md) (Sol-Loop / Inverse Sol-Loop, including 2-Family Mode when Claude is unavailable) for non-trivial PR slices or pre-paid-run checks, letting the user decide. Never claim cross-family sign-off without actually running the loop.
- **WIP hygiene:** Aim for at most one active engineering PR and one bounded spike in flight; list open PRs and unpushed branches before starting new work.

## Hard Integrity, Experiments & Reporting

- Never mark an issue `In review` without a pushed branch/PR or durable repository artifact. Never link `/tmp/*` paths in issues or PRs.
- Do not build hand-maintained bilingual regex NLP prose oracles. Put hard gates on structured schemas, tool contracts, calendar state, and deterministic planner outputs.
- Whenever a deterministic verifier or post-processor sits downstream of an LLM, run a Null-Model / Deterministic Ablation and an out-of-template natural-phrasing check. Report raw model fields separately from post-processed outputs.
- Never store mutable state or spend ledgers inside `.git/`.
- Open post-run handoffs with `Executed: X/Y | Model/checkpoint served: <id> | Branch/PR state: <state>`.
