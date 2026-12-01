---
name: design-council
description: >-
  Run a multi-model, quota-aware council review (coordinator + GPT Sol every round
  + Claude Sonnet on key rounds, with Opus reserved for major-epic escalations) to
  sanity-check ideas, architectural plans, experimental methodology/results, and
  targeted implementation slices before grilling or implementing. Use when the user
  asks for an idea/plan/experiment council, sanity check, or multi-model design audit.
---

# Design & Experiment Council

A structured, read-only multi-model audit for **ideas, plans, experimental validity,
and targeted implementation checks** — distinct from full PR fix loops (`cross-family-loop` / `sol-loop`)
or score-driven PR approvals (`council`).

The goal is **not** forced consensus or `/10` scores. The goal is to surface blind
spots, catch experimental leakage/overfitting early, sharpen disagreements into
falsifiable tests or explicit product decisions, and prepare a cleaner grilling
session with the user. It composes upstream of `codex-control-tower` (before
risky builds/evals) and `agent-work-audit` (when an audit uncovers contested
architecture or experimental validity tradeoffs).

---

## Core Roles & Asymmetric Quota Budget

| Member | Role | Cadence | Reasoning |
| --- | --- | --- | --- |
| **Coordinator** (current agent) | Frames the brief neutrally, verifies every reviewer claim against files/data, maintains the Claim Ledger, shuttles distilled cross-critiques, synthesizes decisions. | Every round | Native |
| **Sol** (latest GPT Sol via `orchestrator_capabilities`) | Invariants, experimental validity, edge cases, concrete counter-examples, minimal architecture. | **Every round** | High |
| **Claude** (`claude-sonnet-5-5` default; `claude-opus-5-5` only for explicit major-epic escalations) | Framing challenges, hidden assumptions, leakage/contamination checks, systems-level alternatives. | **Selective rounds** (Round 1 + cross-exam rounds where framing/architecture is contested) | High |

### 2-Family Council Mode (when Claude is unavailable)
- If Claude models are unavailable/disabled, run **Coordinator + `codex` / `gpt-6.2-sol` + a fresh independent `antigravity` / `gemini-4-neon` framing-challenger** (explicitly assigned Claude's anti-sycophancy, leakage/contamination, and systems-alternative hat), and disclose the 2-family configuration in the synthesis. Never skip cross-family challenge.

### Default Budget (Dynamic, Non-Infinite, Ceiling = 5)
- **Typical target:** **3–4 rounds** with Sol, **2–3 rounds** with Claude. Do **not** aim to burn 5 rounds if fewer suffice.
- **Model tiering:** Default to **`claude-sonnet-5-5`** for routine councils and review loops. Reserve **`claude-opus-5-5`** strictly for explicit major-epic architecture or experimental-methodology escalations.
- **Dynamic Claude cadence:** Claude joins **Round 1** (independent blind critique), **Round 2** (cross-examination), and **any subsequent round only if a substantive framing/architecture split remains open or the proposal mutated materially**. Skip Claude on narrow Sol-only refinement/verification rounds to preserve Antigravity quota.
- **Quota fallback:** If a secondary reviewer hits provider usage limits (e.g., Codex/ChatGPT quota exhausted), transparent fallback is pre-authorized (`gemini-pro-orchestrator-neon` + `claude-sonnet-5-5`) with explicit disclosure in the council synthesis. Never substitute a **primary builder/author** without pausing to ask the user first.
- **Hard ceiling:** **5 rounds** total unless the user explicitly asks to extend.
- **Early stop:** Stop immediately when a round adds no new substantive defect/angle, or when remaining disagreements are purely product/priority choices for the user.
- **Mid-council user check-ins:** Run autonomously through all rounds; pause and ping the user mid-council **only** if a genuine product-decision fork blocks useful further technical rounds.

---

## Sol Subagent & Execution Policy (Codex Delegation Inside Council)

Because Codex hosts `gpt-6.2-sol`, `gpt-6.1-terra`, and `gpt-6-luna` (separate from Antigravity quota), Sol may use Codex subagents to offload wide exploration without polluting its own context window:

1. **Default (Coordinator-gated by surface area):**
   - **Small briefs (~3–6 focused files):** Subagents **off** by default — Sol reads directly to avoid latency/overhead.
   - **Wide sweeps (multi-repo, worktrees, large evidence/log sets):** Coordinator unlocks up to **2–3 read-only subagents**, **depth 1** (no nested subagents): prefer **`gpt-6.1-terra`** for multi-file synthesis and **`gpt-6-luna`** for mechanical grep/log extraction.
   - **Running diagnostic commands / non-mutating checks:** **ON by default** (e.g., greps, log parsing, dry-run scripts, test inspection) unless the coordinator explicitly disables command execution for a given council. Repo-mutating edits, commits, pushes, and PR comments remain **OFF** by default.
   - **Citation integrity guard:** Subagents must return exact `file:line` quotes, and Sol must **spot-verify any high-impact claim directly** before reporting it to the council.
2. **Escalation by Mutual Agreement:**
   - Sol is explicitly invited to **propose and justify** more permissive delegation whenever the investigation would clearly benefit (e.g., running scratch/prototype code, writing temporary verification scripts, spawning >3 subagents, or deeper delegation if the harness allows).
   - Sol must state **what** it wants to run/spawn, **why** the default isn't enough, and the **scope/safety boundary**. The coordinator should generally approve reasonable requests once both sides agree — never silently expand permissions without that explicit exchange.

---

## 0. Pre-Flight (Anti-Sycophancy & Neutral Framing)

Before starting a council (or when the user pitches a new idea to test):

1. **Do not anchor reviewers toward agreeing** with the user's or your own preferred proposal. Frame the brief around the **problem, constraints, candidate options, and null hypothesis** (the simplest baseline that could beat the idea).
2. **State the scope cleanly:**
   - What is being audited (proposal, experiment report, specific files/lines).
   - What is **out of scope** (e.g., style nits, full PR line-by-line review).
   - Hard constraint: **No repo edits, commits, pushes, or PR comments** unless explicitly authorized after mutual agreement. Diagnostic/non-mutating commands are allowed by default (unless restricted for a specific brief). Claude spawns no subagents; Sol follows the **Sol Subagent & Execution Policy** above.
3. **When auditing an experiment, explicitly instruct reviewers to check the 5-Point Hygiene Gate:**
   - **Leakage / contamination:** Any held-out fixture text, names, dates, IDs, or case-specific guards inside prompts, verifiers, or code?
   - **Capability & run parity:** Do challengers share identical tools/verifiers, same run window/provider route, and interleaved execution?
   - **Grading & report-generator blind spots:** Does the metric verify actual user-facing quality/intent (not just schema/ID hits)? **Always inspect report-generation scripts, not just the rendered README** — check for hardcoded pass-rate prose, stale baselines, or uncomputed summary claims.
   - **Power & separation:** What is `n` per cell, and do the cases actually test the claimed architectural difference?
   - **Null-model ablation & paraphrase robustness:** Whenever a deterministic verifier or post-processor sits downstream of a model, run the verifier alone (zero model calls) and against out-of-template natural phrasing, and require reporting raw model outputs separately from recovered/post-processed scores.

---

## 1. Execution Mechanics in T3 Code

1. Call `orchestrator_capabilities` once to resolve the latest available Sol and Claude Sonnet (or Opus when explicitly escalated) models. Never hardcode stale model IDs; if a reviewer hits quota or is unavailable, apply the **Quota fallback** rule transparently and report it.
2. **Preferred mode for inspectable discussions:** Launch two persistent read-only top-level threads via `t3_thread_launch` (one for Sol, one for Claude; omit `workspaceStrategy` so they inspect from project root, passing exact absolute paths for any worktree files).
   - Use `t3_thread_wait` in parallel to wait for both.
   - Use `t3_thread_read` to inspect replies.
   - Use `t3_thread_send` on the existing thread for follow-up rounds so each reviewer retains its own context without re-reading the codebase from scratch.
   - *(If the user explicitly asks for ephemeral delegates instead of threads, use `delegate_task` with `role: "review"`, `mode: "async"`, and carry the Claim Ledger in each round's brief.)*
3. **Never edit scoped files while a reviewer is reading them.**

---

## 2. Round-by-Round Protocol

### Round 1 — Independent Blind Critique (Sol + Claude in parallel)
- Send **both** Sol and Claude the exact same neutral brief + key file paths (max ~5–8 focused files/artifacts so context stays tight).
- Ask each for:
  1. Strongest flaw or invalid assumption in the current plan/experiment.
  2. Concrete evidence (`file:line` or metric) for any defect claimed.
  3. Simplest alternative / null hypothesis worth testing instead.
  4. What is missing from the evaluation or plan (top blind spot).

### Coordinator Verification Pass (Between Every Round)
- **Verify every factual claim and `file:line` citation yourself** before repeating it to the other reviewer or the user. Drop or correct unverified claims.
- Update a compact **Claim Ledger**:
  - `C1 [confirmed | disputed | decision] <short claim> — <evidence>`
  - Track `agreements`, `sharp disagreements`, and `open product decisions`.

### Round 2 — Cross-Examination & Synthesis (Sol + Claude)
- Keep follow-up prompts short (~250–350 words) and targeted:
  - Summarize the **verified agreements** in 2–3 lines (do not re-litigate settled points).
  - Shuttle **Claude's sharpest counter-argument** to Sol, and **Sol's sharpest counter-argument** to Claude.
  - Ask specifically: *"Where does the other proposal break, under what condition would you prefer it, and what single concrete test separates them?"*

### Round 3 — Tightening & Edge-Case Pressure Test (Sol; Claude optional)
- Run Sol on the **updated/refined proposal or open edge cases** (e.g., checking whether a revised mechanism like post-generation quality gates, prefix caching, or a specific eval case holds up under scrutiny).
- Include Claude in Round 3 **only if** the proposal changed direction substantially or a core framing split remains unresolved after Round 2. Otherwise skip Claude to preserve quota.

### Round 4–5 (Optional, Only If Needed)
- Use only if Round 3 uncovered a genuinely new architectural defect or mutated the design enough to need one more cross-check between Sol and Claude.
- Stop as soon as the remaining questions are user decisions rather than technical unknowns.

---

## 3. Presenting Results to the User

Never force artificial consensus. Present a concise, scannable synthesis containing:

1. **Council Threads:** Exact verbatim thread `link`s for every participant + rounds used per member (noting any quota fallback used).
2. **Verified Unanimous Findings:** Defects, contamination, or framing flaws confirmed against actual code/data (`file:line` links).
3. **Where Reviewers Diverged (and Why):** Side-by-side table of each option, where it wins, where it breaks, and the exact test case that separates them.
4. **Coordinator's Independent Take:** Clearly state where you agree, disagree, or changed your mind relative to earlier turns.
5. **Grilling Menu:** 3–5 concrete, high-leverage decisions for the user to lock before any implementation or merge begins.

---

## 4. Guardrails & Evolution

- **No silent implementation:** A council audit ends with synthesis and grilling unless the user explicitly authorized immediate edits/merges.
- **Fight scope creep:** Flag when a reviewer (or the user/coordinator) proposes new subsystems (routers, caches, extra tiers) without measured evidence of need.
- **Living workflow:** When a council surfaces a recurring blind spot (like fixture contamination or grading gaps), add it to Section 0 so future audits catch it automatically.
