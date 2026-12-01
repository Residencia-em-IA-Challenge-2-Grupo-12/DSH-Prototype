---
name: agent-work-audit
description: >-
  Run a read-only forensic audit of prior agent or Codex work across workspace
  git repositories, branches, worktrees, pull requests, T3 threads, tests, and
  experiment artifacts, producing a disposition and remediation plan. Use when
  taking over in-flight work, recovering from stalled or messy agent sessions, or
  verifying unreviewed branches and benchmarks before building or merging.
---

# Forensic Agent Work Audit

A strictly **read-only** investigation protocol for auditing prior agent or Codex
work before touching branches, running paid evaluations, or merging PRs.

## Core Posture

- **Strictly read-only until user sign-off:** Do not edit files, commit, push,
  delete branches/worktrees, close PRs, or trigger paid API calls during the
  audit.
- **Verify raw evidence, never prose alone:** Never accept PR descriptions, agent
  handoff notes, `"Met"` claims, or rendered markdown tables at face value. Verify
  every claim against git diffs, raw JSON/log/cost artifacts, and freshly run
  local checks.
- **Cite exact sources:** Ground every finding in verified `<file>:<line>` paths,
  commit SHAs, command outputs, and verbatim T3 thread `link`s.
- **Keep external tools consistent:** Use the command sequence and templates in
  [audit-checklist.md](./references/audit-checklist.md).

---

## 5-Phase Forensic Protocol

### Phase 1 — Surface Inventory
1. Enumerate every git repository and worktree in the workspace (`git status`,
   local vs. remote branches, unpushed commits, stashes, and `git worktree list`).
2. List open and draft PRs plus relevant tracker issues to spot WIP overlap,
   diverged bases, or stale links.
3. List recent T3 threads (`t3_thread_list`) tied to those branches, PRs, or
   worktrees to map where code was authored or reviewed.

### Phase 2 — Thread & Chat Forensics
1. Read relevant prior threads (`t3_thread_read` on `messages` and, when needed,
   `activity`) to uncover:
   - Silent scope pivots, abandoned spikes, or half-finished refactors.
   - Mid-turn provider crashes, quota fallbacks, or unverified retries.
   - Local commits or review fixes sitting in a worktree that never reached the PR
     or main checkout.
2. When referencing any thread in the report, cite its verbatim `link`.

### Phase 3 — Code, Architecture & Test Verification
1. Inspect `git diff <base>..<head>` (and `git diff --check`) for each active
   branch or worktree rather than trusting commit titles.
2. Run existing unit tests, typechecks, linters, and offline dry-runs directly in
   each target checkout and record exact `passed / total` counts.
3. Audit structural hygiene:
   - Scope drift, accidental edits outside the target module, or stacked-PR
     entanglement.
   - Mutable state or ledgers written inside `.git/` or hardcoded `/tmp/*` paths
     referenced in PRs/issues.
   - Contract/protocol mismatches, skipped/weakened assertions, or doc-vs-code
     drift.

### Phase 4 — Experiment & Artifact Integrity *(when evals/benchmarks exist)*
1. Cross-check rendered reports and README tables against raw JSON/JSONL outputs,
   stderr logs, and spend ledgers—inspect report-generator scripts directly.
2. Check for methodology pitfalls:
   - **Templated or leaked fixtures:** Synthetic inputs tailored to match a simple
     heuristic or rule baseline.
   - **Missing ablations:** Deterministic verifiers/post-processors without a
     null-model baseline or out-of-template natural-phrasing check.
   - **Conflated metrics:** Post-processed/recovered scores reported without raw
     model outputs alongside them, or hand-maintained regex NLP prose oracles.

### Phase 5 — Disposition & Remediation Plan
Open the handoff with a compact status line (`Inventory: X repos, Y worktrees, Z open PRs | Audited SHA(s): ... | Checks run: ...`), then present:
1. **Verified Disposition Table:** Classify every branch, PR, worktree, and
   significant artifact as `Keep`, `Consolidate`, `Fix`, `Park`, or `Discard` with
   commit SHA, evidence (`file:line` or test count), and thread `link`.
2. **Ranked Findings & Gaps:** Concrete bugs, missing checks, or methodology flaws
   observed directly.
3. **Ordered Remediation Plan:** Smallest safe sequence of steps (preserving
   unique code/tests/artifacts before any cleanup).

**Next-step prompt (do not auto-execute):** Ask the user how they want to proceed
and proactively suggest the best matching next workflow when relevant:
- Suggest **`codex-control-tower`** if remediation needs multi-file fixes, branch
  consolidation, or benchmark re-runs in isolated worktrees.
- Suggest **`design-council`** if core architecture, PR consolidation strategy, or
  experiment validity has contested tradeoffs worth auditing first.
- Offer **direct localized edits** if only small (`<30`-line) fixes or doc/PR
  updates remain.
