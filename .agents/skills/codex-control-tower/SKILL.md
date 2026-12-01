---
name: codex-control-tower
description: >-
  Coordinate Gemini as Control Tower with isolated Codex worktree workers: scope
  tight contracts, dispatch builds and test-fix loops, guard against Codex
  pitfalls, verify raw outputs, handle small fixes locally, and proactively
  suggest cross-family audits or councils. Use as the default workflow for
  multi-file builds, refactors, harnesses, and live-API runs unless the user
  prefers direct edits.
---

# Codex Control Tower Workflow

A structured orchestration pattern pairing a Gemini Control Tower (scoping,
contracts, verification, small edits, PR triage) with Codex (`gpt-6.2-sol`)
isolated worktree execution—capturing Codex's speed while blocking its common
failure modes.

## When to Use (Recommended Default, Not Mandatory)

- **Suggest or apply by default** for multi-file features, refactors, test-fix
  loops, benchmark harnesses, or live-API experiment runners.
- **Skip delegation** for localized fixes (`<30` lines), pure doc edits,
  read-only checks, or whenever the user explicitly asks for direct main-thread
  edits.
- **Separation guard:** Do **not** silently absorb a failed or rate-limited
  worker's multi-file build/test loop into the main thread; recover or replace
  the worker in the same worktree.
- **Dirty or inherited branches:** If resuming unclear prior agent work, suggest
  running `agent-work-audit` first before building on top.

---

## Phase 1 — Scope, Pre-Flight & Contract Brief

1. **WIP & branch check:** Check open PRs, `git status`, and unpushed branches
   before starting a new track so work builds cleanly on the intended base.
2. **Proactive pre-build audit check (`design-council`):** If the task touches
   core architecture, external wire contracts, or paid experiment methodology,
   briefly state what risk a pre-build critique would check and **ask the user**
   whether to run `design-council` before dispatching a build.
3. **Write a crisp contract brief:** Every worker brief must specify:
   - Exact objective and target file boundaries.
   - Explicit **Do-Not-Touch** list (existing tests, unrelated modules, governance
     docs).
   - Authoritative schemas, endpoints, and flags—plus a rule **forbidding** web
     scraping when schemas are already provided.
   - Applicable anti-pitfall rules from
     [codex-pitfalls.md](./references/codex-pitfalls.md) (especially natural
     non-templated fixtures, null-model ablation, raw-vs-recovered reporting,
     no regex prose oracles, and no mutable state inside `.git/`).
   - Mandatory offline checks (unit tests, dry-run, lint/diff checks) the worker
     must execute and paste results from.

---

## Phase 2 — Isolated Worktree Dispatch & Failure Recovery

1. Call `orchestrator_capabilities` once per thread before delegating.
2. Dispatch `codex` (`gpt-6.2-sol` by default) in an **isolated worktree** using
   the T3 Code orchestration rules in
   [t3-orchestration.md](./references/t3-orchestration.md).
3. **Failure & crash recovery:**
   - **Mid-turn provider error (e.g., `HTTP 400`) or poisoned context:** Recover
     inside the **same worktree** using a fresh context session or replacement
     worker rather than discarding local commits or absorbing the loop.
   - **Primary builder hits quota:** Pause and **ask the user** before
     substituting another provider or model.
4. Keep paid API execution **off** (`--dry-run` / offline tests only) until Phase 3
   passes—or enforce an explicit hard budget cap and dry-run parity check first.

---

## Phase 3 — Control Tower Pitfall Gate & Raw Verification

Before accepting a slice, committing to main review, or authorizing paid spend:

1. **Inspect diffs & hygiene directly:** Check `git status`, `git diff
   <base>..<head>`, and `git diff --check` in the worker's worktree.
2. **Verify raw artifacts & re-run checks:** Run key offline tests/dry-runs
   yourself and inspect raw JSON/JSONL/log outputs—not only the worker's summary.
3. **Run the 7-point pitfall gate** in
   [codex-pitfalls.md](./references/codex-pitfalls.md):
   - Teaching-to-the-test templated fixtures or missing null-model ablation
   - Repeated prompt/schema payload bloat
   - Unnecessary web scraping despite supplied schemas
   - Hand-maintained regex prose oracles
   - Mutable state inside `.git/` or `/tmp/*` links in repo docs/issues
   - Scope creep, stale doc citations, or unverified `"Met"` claims
   - Skipped or weakened test assertions

---

## Phase 4 — Localized Fixes & Proactive Review Escalation

1. **Right-size fixes:** Apply localized review fixes (`<30` lines) directly in
   the worktree and re-run affected tests; route multi-file rewrites back to the
   worker as one concise, `file:line`-grounded delta.
2. **Proactive cross-family review check (`cross-family-loop`):** When the slice
   is non-trivial, alters critical contracts/security/eval logic, or precedes a
   paid run or PR ready-for-review handoff, recommend `cross-family-loop`
   (**Inverse Sol-Loop** when Codex built; **Sol-Loop** when Gemini built) with
   a 1-sentence reason and **ask the user** whether to run it.
3. **Post-run & PR handoff hygiene:**
   - Never merge or close stacked/dependent PRs silently; leave PRs open for user
     review unless instructed otherwise.
   - Open post-run or experiment reports with:
     `Executed: X/Y | Model/checkpoint served: <id> | Branch/PR state: <state>`
