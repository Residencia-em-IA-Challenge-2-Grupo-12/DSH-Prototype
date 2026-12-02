---
name: strategic-exchange
description: >-
  Run a strictly opt-in, 2–3 turn cross-family strategic sparring exchange on a
  persistent read-only thread (Coordinator + top reasoning partner, e.g., GPT
  Astra) to stress-test experiment results, resolve post-run strategic forks, and
  plan next steps. Invoke ONLY when explicitly requested or facing a genuine
  high-leverage decision with spare credits—never auto-suggest on routine work.
---

# Strategic Exchange (Opt-In Cross-Family Sparring)

A lightweight, **explicitly opt-in** 2–3 turn sparring protocol between the
Coordinator and a strong cross-family reasoning partner on a **persistent,
read-only top-level thread**.

- **When to use:** Only when the user asks for an exchange or faces a genuine
  post-experiment or roadmap decision fork with concrete results in hand and
  spare provider credits.
- **When NOT to use:** Routine coding, bug fixes, single-ticket builds, or
  open-ended brainstorming without real artifacts. Do **not** add this skill to
  default `AGENTS.md` triggers; reserve it for deliberate strategic inflection
  points.
- **How it differs from siblings:** `design-council` runs a formal blind
  multi-reviewer audit with a Claim Ledger before risky builds;
  `cross-family-loop` reviews concrete PR diffs and tests before merge/spend;
  `strategic-exchange` is interactive back-and-forth sparring over observed
  evidence and next-step tradeoffs.

---

## Core Guardrails

1. **Concrete artifacts required:** Ground Round 1 in real files, diffs, raw
   experiment outputs, or roadmap documents. Never run abstract speculation.
2. **Strictly read-only:** Zero repo edits, commits, pushes, PR comments, or
   live paid API calls inside the exchange thread. Non-mutating reads and local
   checks are allowed.
3. **Always defend the null hypothesis:** Require evaluating the simplest
   *"keep baseline / do nothing / park this track"* option alongside any new
   proposal to prevent scope creep.
4. **Verify before echoing:** Between every turn, the Coordinator must verify
   every factual claim and `file:line` citation directly against files or raw
   artifacts before pushing back or reporting to the user.
5. **Hard 2–3 turn cap:** Stop immediately after Round 2 if positions converge or
   remaining choices are pure user priorities. Use Round 3 only when a genuine
   technical/strategic disagreement remains unresolved.

---

## Execution Protocol

1. **Resolve partner model:** Call `orchestrator_capabilities` once per thread
   and select the highest-reasoning cross-family model available (e.g.,
   `codex` / `gpt-6.2-astra` with `reasoningEffort: "high"` when the Coordinator
   is Gemini).
2. **Round 1 — Framing & Blind-Spot Hunt:** Launch **one** persistent top-level
   thread via `t3_thread_launch` (omitting `workspaceStrategy` to read from
   project root, passing exact absolute paths for any worktree files or raw
   artifacts). Keep the prompt tight (~450–650 words), ask for:
   - Experimental/analytical blind spots or overclaimed metrics;
   - Defense of the simplest baseline ("do nothing / park");
   - Side-by-side comparison of 2–3 concrete next-step options (`A / B / C`),
     where each breaks, and what single observation would flip the choice;
   - Immediate PR/WIP hygiene if relevant.
3. **Wait, Read, Verify:** Wait via `t3_thread_wait`, read the reply via
   `t3_thread_read`, and directly verify every cited metric, scorer rule, and
   `file:line` claim.
4. **Round 2 — Targeted Pushback (`t3_thread_send`):** Send one concise
   follow-up (~300–450 words) on the same persistent thread: list verified
   agreements briefly, raise 2–3 sharp counter-arguments grounded in code/data,
   and explicitly ask whether Round 3 is needed or whether both sides converge.
5. **Round 3 (Optional):** Run only if Round 2 uncovered a material unverified
   claim or unresolved architectural split.

---

## Output to the User

- Link the persistent thread verbatim (`link` from `t3_thread_launch`).
- Report verified blind spots/defects caught during the exchange (with exact
  file/artifact links).
- Present the converged or sharply contrasted next-step options, explicit
  **reopen / flip triggers**, and a 2–4 item decision menu for the user.
