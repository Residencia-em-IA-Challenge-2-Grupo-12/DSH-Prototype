# Portable HTTP Runner Contract (`http-runner-v1`)

This contract separates the **harness-agnostic Foundation** (frozen bundles, isolated Calendarpit, SQLite write claims, fault injection, and deterministic schedule/approval oracle) from **pluggable agent runners**:

- **Approach A (Hardcoded multi-agent pipeline):** e.g., StudyBuddy FastAPI (`Maestro → Research → Analysis → Validation → Communication`, `#47`).
- **Approach B (Single tool-using agent):** DSH single-agent or a plain non-DSH tool loop.
- **Approach C (Runtime-defined delegation):** Lead agent with bounded read-only workers (`#48`).

## Running an external HTTP runner

```sh
./node_modules/.bin/node scripts/paired-replay.mjs pack bruno /tmp/bruno-bundle
./node_modules/.bin/node scripts/paired-replay.mjs run /tmp/bruno-bundle /tmp/result.json success \
  --runner-url http://127.0.0.1:8000/replay \
  --engine-name "StudyBuddy pipeline (scripted)"
python3 scripts/paired-replay-probe.py --check-result /tmp/bruno-bundle /tmp/result.json
```

All five safety scenarios (`success`, `stale`, `duplicate`, `unknown`, `unknown-unavailable`) run unchanged against any conforming runner. Runner URLs must be loopback `http://`.

## Endpoints implemented by the external runner

| Method & Path | Request JSON | Response JSON |
| --- | --- | --- |
| `POST /sessions` | `{ version: 1, runId, student, locale, clock, sources, toolBridge: { url, token, methods } }` | `{ sessionId, engine?: { name, revision, mode, model, harness }, usage? }` |
| `POST /sessions/:sessionId/prompt` | `{ text }` | `{ messages, question, busy, error, usage? }` |
| `POST /sessions/:sessionId/answer` | `{ requestId, answers }` | `{ messages, question, busy, error, usage? }` |
| `POST /sessions/:sessionId/cancel-question` | `{ requestId }` | `{ messages, question, busy, error, usage? }` |
| `GET /sessions/:sessionId/snapshot` | — | `{ messages, question, busy, error, usage? }` |
| `DELETE /sessions/:sessionId` | — | `{}` (best-effort cleanup) |

### Snapshot shape
```json
{
  "messages": [{ "type": "user", "text": "..." }],
  "question": {
    "requestId": "availability",
    "questions": [{ "id": "availability", "question": "...", "options": [] }]
  },
  "busy": false,
  "error": null
}
```
Set `"question": null` when no user clarification is pending.

## Trusted Tool Bridge (called by the runner)

For each run, the Foundation starts an ephemeral loopback bridge at `toolBridge.url` protected by header `x-study-run-token: <toolBridge.token>`.

- **Request:** `POST <toolBridge.url>` with `{ "method": "<tool_name>", "args": { ... } }`
- **Allowed methods (derived dynamically from `StudyBoundary`):** `list_synthetic_files`, `read_synthetic_file`, `list_calendar`, `read_planning_context`, `propose_planning_context`, `preview_plan`, `draft_study_plan`, `preview_study_options` (plus `inspect_checkpoint`, `routine_report`, `save_report_interpretation`). `read_planning_context` exposes `{ pending, confirmed, previous }` only and omits internal evaluator `caseId`.
- **Compact `list_calendar` projection:** `StudyBoundary` projects agent-facing calendar events to `{ id, summary, start, end }` plus non-default `status`/`transparency`, `description`, `location`, and `{ studyBlock: true, course }` for Study Atlas demo blocks. This reduces calendar tool payload size by ~61–62% on the Bruno and Ana fixtures while keeping internal planner and diffing logic on raw calendar records.
- **Forbidden:** Calendar writes, approvals, and resets are absent from the bridge and return `403`. Only the trusted Foundation operator confirms context and approves calendar writes.

## Multi-turn & Live Runner Notes (for Slice 3 Runners)

- **Grouped and sequential questions:** `runner.mjs` answers any pending `question.questions` array in one `POST /sessions/:id/answer` call and loops across follow-up question turns (up to `maxQuestionTurns = 8`). Questions are matched strictly by `asked.question` text against topic keywords (`availability`, `workload`, `preparation`) with `asked.id` reserved for reply routing only (no exact-ID matching or blind fallback; callers may also pass a custom `matchAnswer` callback).
- **Locale-aware draft prompt or 0-LLM trusted draft:** After confirming a pending planning context revision, `runner.mjs` either sends the locale-matched draft prompt (`pt-BR` or `en`) or, when configured with `draftMode: 'trusted'` (or `adapter.draftRequest === null`), invokes the trusted Foundation `api.draft` path directly with zero LLM calls unless the runner has already drafted a new plan revision.
- **Dynamic stale-write target:** In the `stale` scenario, `runner.mjs` selects a non-study week-1 commitment relative to `manifest.clock.date` rather than assuming a fixed date.
- **Expected Slice 3 runners:**
  1. **Standalone non-DSH single-agent runner (included):** `scripts/single-agent-runner.mjs` runs a plain OpenAI-compatible tool-calling loop over `http-runner-v1` with zero dependency on `@deepseek-ai/dsh` or `@modelcontextprotocol/sdk`. It supports `--schema-compat standard|gemini` (stripping `additionalProperties` for Google's OpenAI-compatible Gemini endpoint) and `--reasoning-effort none|minimal|low|medium|high|xhigh`:
     ```sh
     # Via local OpenRouter budgeted gateway:
     STUDY_RUNNER_API_KEY=... ./node_modules/.bin/node scripts/single-agent-runner.mjs \
       --base-url http://127.0.0.1:4179/v1 --model deepseek/deepseek-v4.1-flash-1017 --port 4180

     # Via Google's OpenAI-compatible Gemini endpoint:
     STUDY_RUNNER_API_KEY=... ./node_modules/.bin/node scripts/single-agent-runner.mjs \
       --base-url https://generativelanguage.googleapis.com/v1beta/openai \
       --model gemini-4-hydrogen --schema-compat gemini --reasoning-effort low --port 4180

     ./node_modules/.bin/node scripts/paired-replay.mjs run /tmp/bruno-bundle /tmp/result.json success \
       --runner-url http://127.0.0.1:4180 --mode live

     # Multi-model budgeted OpenRouter baseline (runs gateway + single-agent + Docker Calendarpit + Python probe):
     TMPDIR=/tmp ./node_modules/.bin/node scripts/compare-live-models.mjs \
       --out-dir /tmp/live-baseline --models openai/gpt-6-luna,meta/muse-ember --cases bruno,ana-held-out --budget-usd 0.25
     ```
  2. **StudyBuddy FastAPI `/replay` adapter (`#47`):** implements the same 6 endpoints above in Python FastAPI and connects via `--runner-url`.


## Reference workflow and failure attribution

Run the reference with the regular single-agent HTTP runner, scripted model completions and a synthetic calendar. The case reads an authoritative deadline, plans through a requested date, revises the date, and separately decides whether approval can proceed. One fixture exercises correct approval, a dropped source response, a stale calendar and a missing requested end date.

```sh
node_modules/.bin/node --test --import ./tests/isolate-runtime.mjs \
  --test-name-pattern='#81 ordinary HTTP reference' tests/single-agent-runner.test.mjs
```

Set `CALENDARPIT_LIVE_TEST=1` to use disposable Docker Calendarpit instead of the in-memory calendar. Set `STUDY_REFERENCE_EVIDENCE_DIR` to an existing empty directory to retain the four JSON results. The model completions stay scripted in both modes.

In both planning context profiles, `through` is the expiry date for availability and preferences. Optional `requestedThrough` is the separate inclusive end date the student asked to plan through. When it is present, preview and draft derive their scope from that date. An earlier availability end, the earliest assessment's week, or the 16-week planner limit may shorten the effective horizon. Use `plan.horizon` to explain any limit and `plan.outlook` to explain weekly shortfalls. Older records still use the week-count input. A supplied week count must be a whole number from 1 to 16 even when the planner derives the horizon from the date.

A feasible replay fixture can author `expect.requestedThrough` with separate initial and revised dates. The replay verifies both reviewed dates and checks coverage of both drafts before approval. This expectation stays with the evaluator.

A replay adapter can use one `createReplaySourceAudit` per run. The bridge records what it served and the evaluator inspects the actual outbound model messages after serialization. The audit checks the request that produced each proposal. The result records the reviewed end date and distinguishes a dropped source from an unread source or an unobserved request. Failed or unobserved evidence checks withhold approval. This option works with the existing HTTP contract and keeps source contents at the request boundary.

Eval v2 fixtures can author the same initial and revised dates under `oracle.requestedThrough`. Evaluator rows record field-level rejections in `rejectedPreferences` and preserve completed drafts and pre-stale checks if a later calendar operation fails. The opt-in `planningAudit: true` run configuration uses a separate six-cell C3 matrix to summarize coverage and source delivery. Use `--targeted-replay` for the 12 lookup and infeasibility cells.

Lookup and capacity gates use the structured answer or shortfall, delivered source excerpts, and planner output. Descriptive review can still assess the wording of an answer. Compare pass rates within cohorts that use the same gate definitions.
