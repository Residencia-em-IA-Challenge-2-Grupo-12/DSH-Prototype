---
name: cross-family-loop
description: >-
  Run a Control-Tower-mediated cross-family implementation and audit loop:
  solo build with an optional single mid-slice Contract Checkpoint on complex
  slices, followed by a fresh uncontaminated cross-family review loop
  (Sol-Loop / Inverse Sol-Loop) with Sonnet 5.5 default and clear quota-fallback
  rules. Recommended and proactively suggested before non-trivial PRs, contract
  changes, or paid experiment runs; trivial localized edits or pure docs do not
  require it unless requested.
---

# Cross-Family Implementation & Review Loop

A structured, quota-aware workflow for hardening and reviewing PR slices across
model families (Codex / OpenAI, Gemini Neon, Claude Sonnet) **without** letting
direct peer-to-peer chatter create authority drift, double quota burn, or shared
blind spots.

> **When to apply vs. suggest:** Trivial edits (`<30` lines), straightforward
> fixes, and pure documentation updates do not require this loop unless the
> user asks for it. For non-trivial engineering slices, core contract changes, or
> pre-paid-run checks, proactively recommend running this loop (and explain why)
> when orchestrating via `codex-control-tower`, after `design-council` locks
> architecture, or when finishing a Gemini-authored build. Once invoked, its
> cross-family review invariants apply strictly.

---

## Core Principles

1. **Control Tower mediates everything:** Worker threads never steer or message
   each other directly. The Control Tower verifies every finding against actual
   files before relaying deltas.
2. **Fresh eyes for final audit:** Any mid-implementation Contract Checkpoint
   uses a **separate** read-only delegate from the final post-implementation
   review loop so final auditors stay uncontaminated by the builder's path.
3. **Model tiering:** Default to **`claude-sonnet-5-5`** for Claude review
   slots. Reserve **`claude-opus-5-5`** strictly for explicit major-epic
   escalations.
4. **2-Family Mode (when Claude is unavailable):**
   - **Codex built → Inverse Sol-Loop:** Fresh read-only `antigravity` /
     `gemini-4-neon` (or `gemini-pro-orchestrator-neon`) delegate audits.
   - **Gemini built → Sol-Loop:** Fresh read-only `codex` / `gpt-6.2-sol`
     delegate audits.
   - **No same-family self-review:** Never let Codex certify Codex (e.g., Sol
     reviewing Sol) or Gemini certify Gemini without cross-family sign-off.
5. **Worker failure & quota-exhaustion policy:**
   - **Never absorb a failed or rate-limited worker into the Control Tower:**
     Resume the worker or launch a replacement worker in the same worktree; do
     not pull multi-file build/test/API loops into the main thread.
   - **Primary builder / author hits quota:** **Pause and ask the user** before
     substituting another provider or model.
   - **Secondary reviewer hits quota:** Transparent fallback is pre-authorized
     (e.g., Codex/ChatGPT limit → `gemini-pro-orchestrator-neon` +
     `claude-sonnet-5-5`, or Claude disabled → 2-Family Mode above), and the
     exact substitution + reason **must** be disclosed in the PR body and user
     handoff.

---

## Phase 1 — Build + Bounded Contract Checkpoint

### Small or straightforward slices (< ~300 LOC, single boundary)
- The builder runs solo in its worktree through local tests, then proceeds
  directly to Phase 2.

### Complex slices (~300+ LOC, multi-module contracts, security/isolation boundaries, or external wire protocols)
1. **Stage 1A (Contracts & Core):** Instruct the builder to land schemas,
   interfaces, and tricky boundary logic first (committed or cleanly staged on
   the worktree branch) and pause before wiring the full test matrix and CLI
   plumbing.
2. **Contract Checkpoint (1 bounded read-only pass):**
   - Control Tower launches **one** read-only `delegate_task` (`role: "review"`)
     from an **opposite model family**:
     - Codex building → `gemini-pro-orchestrator-neon` or `claude-sonnet-5-5`.
     - Gemini building → `gpt-6.2-sol` or `claude-sonnet-5-5`.
   - Scope strictly to **contract bugs, missing invariants, security/isolation
     holes, and protocol mismatches** (explicitly forbid style nits and scope
     creep).
   - Control Tower verifies every cited `file:line` claim, drops false
     positives, and sends **one** concise delta to the builder.
3. **Stage 1B (Completion):** Builder applies the verified delta, finishes
   wiring + tests, and commits locally.
4. **On-demand unblock:** If the builder hits a genuine spec ambiguity or
   protocol dead-end, the Control Tower may run one targeted read-only consult
   with the opposite family — never direct peer-to-peer `t3_thread_send`.

---

## Phase 2 — Fresh Post-Implementation Cross-Family Audit

1. **Always start fresh:** Launch new read-only `delegate_task` review(s)
   (`role: "review"`, `mode: "async"`) after tests pass — never reuse the
   Contract Checkpoint thread and never use `t3_thread_send` for a new review
   round.
   - **Opposite-family primary auditor:**
     - Codex built → **Inverse Sol-Loop** with `gemini-pro-orchestrator-neon`
       (plus optional `claude-sonnet-5-5` or `gpt-6.2-astra` security pass for
       high-risk/isolation slices).
     - Gemini built → **Sol-Loop** with `gpt-6.2-sol` / `gpt-6.2-astra` (falling
       back transparently to `claude-sonnet-5-5` + `gemini-pro-orchestrator-neon`
       if Codex quota is exhausted).
2. **Triage & fix:**
   - Control Tower verifies all findings against actual code/tests.
   - Fix small/localized findings directly in the Control Tower; send large
     structural rewrites back to the builder worktree thread.
   - Re-run affected + full test suites locally after fixes and commit.
3. **Confirmation rounds (R2, R3):**
   - Each confirmation round is a **new `delegate_task`** scoped to
     `git diff <prev>..<head>` + the item-by-item checklist until
     `VERDICT: APPROVE`.
   - Cap churn at **2–3 fix rounds** before the Control Tower intervenes or
     re-scopes; once all blockers are resolved and approved, ship rather than
     chasing non-blocking polish.

---

## Phase 3 — PR Handoff

- Push and open the PR (referencing the issue without prematurely closing it if
  later slices remain).
- Link + watch CI checks until green, then `unwatch_pull_request` before
  handing the PR back **open** for user review.
- Record the exact audit trail (models used, rounds, verdicts, and any
  transparent quota fallback) in both the PR description and the handoff summary.
