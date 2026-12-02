# Study Atlas — Current Status & Handoff Anchor

> Read this first when starting a new thread. Keep this page under 65 lines; update it when a decision, baseline, or priority changes.

## Current Baseline (`main`)

- **Post-#78 baseline:** `main` at `c7e6cf3` (merged 2026-12-01) includes `previewPlan`, the Eval v2 foundation, multi-provider gateway, and `gemini-paid` route (`#74`–`#78`).
- **Stage 2 sealed run:** Exposed PDF lookup access and horizon bugs, plus prose-oracle fragility. Resolve these with objective checks and preserve the distinction between model fields and post-processed results.
- **Portable architecture:** Foundation behind `http-runner-v1` supports comparing StudyBuddy's staged pipeline, a single-agent runner, and bounded read-only delegation on equal footing.
- **Live single-agent baseline:** See [2026-11-24 evidence](evidence/live-single-agent-baseline-2026-11-24/README.md) for the model comparison and its limitations.

## Undated Priority Queue

| Priority | Track / Issues | Concrete Goal |
| --- | --- | --- |
| **Now (High)** | **Consolidated replay (`#82`)** | Consolidate `#81` and the clean objective parts of `#80`/`#79` onto `main`, preserving evidence and review gates. |
| **Next (High)** | **Clairic & extractions (`#84`)** | `In review` via PR #86 (Stage 3.3 + 3.4 complete). Keep `gpt-6-luna` default; `liquid/d1.2-ultra` & `pplx-decider-v1.3` parked behind replay-trace triggers; close `#84` on merge. |
| **Next (High)** | **Interface walkthrough (`#44`)** | Run 3–5 classmate walkthroughs using `exp/interface-comparison`; publish findings and the winning direction. |
| **Next** | **`#83`** | Keep visible for follow-up alongside the consolidated replay and evaluation; consult the issue for its current scope and dependencies. |
| **Next** | **Approach A vs B (`#47`, `studybuddy`)** | Compare the staged StudyBuddy pipeline with the single-agent approach and carry proven choices into a later `studybuddy` rewrite. |
| **Later (Parked)** | **Delegation, solver and product polish (`#48`, `#45`, `#11`, `#12`, `#46`, `#14`, `#15`, `#42`, `#43`, `#5`)** | Revisit after core architecture and UI settle; retain existing decision and evidence gates. |

## Open / Parked Branches & Preservation

- **Parked draft PRs:** `#59` (`exp/routine-preference`) and `#60` (`exp/checkin-preference`) remain parked until after `#44` walkthroughs and `#47` results.
- **Local preview:** `exp/interface-comparison` at `7717a69` retains `?lab=0` and the walkthrough checklist.
- **Research:** See [PDF retrieval options](research/stage2-pdf-retrieval-options-2026-11-28.md), [Clairic extraction evaluation](research/clairic-extraction-evaluation.md), [sandbox options](research/sandbox-options-research-2026-11-11.md), and [product opportunity audit](research/product-opportunity-audit-2026-11-23.md).
- **Archived pre-baseline draft PRs:** `#17`, `#19`, `#20`, `#22`, and `#24`–`#35` are preserved at tags `archive/pr-<N>`.

## Working Rules

- Follow [AGENTS.md](../AGENTS.md), including the one-engineering-PR plus one-bounded-spike WIP cap, listing open PRs and unpushed branches before new work, and durable artifacts for `In review`.
- Proactively suggest cross-family verification for non-trivial merges, contract changes, and paid runs (never claiming sign-off without running it). Run null-model ablations and out-of-template phrasing checks for deterministic downstream verifiers; report raw and post-processed outputs separately.
- Autonomous spikes get one bounded pass (hypothesis → inspectable check → uncertainty reduced); pause before stacking synthetic layers unless unblocking a `Now` priority. Keep hard gates on structured, deterministic contracts rather than hand-maintained prose oracles.
- Keep mutable state and spend ledgers out of `.git/`. Start post-run handoffs with `Executed: X/Y | Model/checkpoint served: <id> | Branch/PR state: <state>`.
- Apply the [product scope guard](foundation-roadmap.md#product-scope) and the evidence, handoff, and decision gates in [CONTRIBUTING.md](../.github/CONTRIBUTING.md).
