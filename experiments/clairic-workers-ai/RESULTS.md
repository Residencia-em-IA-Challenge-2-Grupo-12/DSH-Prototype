# Clairic Workers AI benchmark results

Stage 3.3 ran on 2026-12-01 at `9704e8ab11c68a8df1f3d8ccfb25b4f9395710b4`. Each arm used the same ten synthetic PDFs, with six English or Brazilian Portuguese syllabi containing deadlines and four negatives. The rules baseline and Luna used Poppler text. Workers AI ran Clairic Flash (9B) and Clairic (27B) on Poppler text and native PDF.

## Smoke gate and spend

Both Flash calls on `en-syllabus-table-2p` returned HTTP 200 and `status: ok`, with all five answers parsed, usage present, zero errors, and zero budget skips. Both served `clairic-flash`.

| Input | Deadline grounded | Strict all fields grounded | Truncated | Input tokens | Passes | Latency (ms) | Cost (USD) |
| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: |
| Poppler text | 0/1 | 0/1 | Yes | 2,680 | 20 | 1,102.112 | $0.000268 |
| Native PDF | 1/1 | 1/1 | No | 15,910 | 20 | 1,412.899 | $0.001591 |

The smoke run settled **$0.001859** against its $0.02 budget. The matrix scored **60/60** evaluations and settled **$0.06321454** against its $0.13 budget. The ledgers reconcile to **$0.06507354 combined**, within the $0.15 limit. All 52 paid calls have known costs. Workers AI charges are calculated from reported input tokens and the runner's rates. Luna charges use OpenRouter's reported `usage.cost`.

The source artifacts are `report.json` and `spend-ledger.json` in both `workers-ai-smoke/` and `workers-ai-live-9704e8a/` under the Issue 84 artifact directory.

## Typed values and evidence on the six positives

| Arm | `raw_typed_exact.due_date` | `raw_typed_exact.due_time` | `quote_verbatim` | `quote_normalized` | `operative_quote` | `evidence_span_exact` | `deadline_grounded` | `strict_all_fields_grounded` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `poppler_rules` | 1/6 | 1/6 | 3/6 | 3/6 | 1/6 | — | 1/6 | 0/6 |
| `clairic_flash_text` | 0/6 | 2/6 | 6/6 | 6/6 | 4/6 | 6/6 | 0/6 | 0/6 |
| `clairic_flash_pdf` | 6/6 | 4/6 | 5/6 | 6/6 | 6/6 | 0/6 | 4/6 | 4/6 |
| `clairic_27b_text` | 2/6 | 3/6 | 6/6 | 6/6 | 5/6 | 6/6 | 0/6 | 0/6 |
| `clairic_27b_pdf` | 3/6 | 5/6 | 5/6 | 6/6 | 6/6 | 0/6 | 3/6 | 3/6 |
| `gpt6_luna_text` | 6/6 | 6/6 | 3/6 | 4/6 | 4/6 | — | 4/6 | 4/6 |

An exact time includes a literal null on the date-only syllabus. `deadline_grounded` requires both exact typed values and an operative quote. `strict_all_fields_grounded` also requires exact course and assessment names. Both native PDF arms returned blank `state_text` and no evidence spans on the six positives. Quote checks for those records used the Poppler text fallback.

Native PDF improved grounded deadlines from 0/6 to 4/6 for Flash and from 0/6 to 3/6 for Clairic 27B. Flash PDF returned all six dates and omitted the printed time on two Portuguese syllabi. Clairic 27B PDF grounded the three English deadlines. Luna grounded 4/6 from Poppler text, with exact typed dates and times on all six. The rules baseline grounded the date-only syllabus.

## Negative cases and the date-only syllabus

A negative case is a false positive when any of its five raw fields is non-null. The five field columns count `p_null >= 0.5` among observed negative cases. The final column gives the observed score for `due_time` on `pt-ementa-sem-hora-2p`. All six arms correctly returned a literal null for that time, including all four Workers AI arms with `p_null >= 0.5`. A dash indicates missing probability observations.

| Arm | Negative case false positives | `course_name` | `assessment_name` | `due_date` | `due_time` | `evidence_quote` | Date-only `due_time` p_null |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `poppler_rules` | 3/4 (75%) | — | — | — | — | — | — |
| `clairic_flash_text` | 4/4 (100%) | 3/4 | 4/4 | 3/4 | 3/4 | 1/4 | 0.997814079557511 |
| `clairic_flash_pdf` | 4/4 (100%) | 3/4 | 3/4 | 1/4 | 1/4 | 1/4 | 0.9872755668194897 |
| `clairic_27b_text` | 3/4 (75%) | 4/4 | 4/4 | 4/4 | 3/4 | 1/4 | 0.9706630593309147 |
| `clairic_27b_pdf` | 3/4 (75%) | 4/4 | 4/4 | 2/4 | 1/4 | 1/4 | 0.9953749508428382 |
| `gpt6_luna_text` | 0/4 (0%) | — | — | — | — | — | — |

## Completion, latency, and usage

| Arm | `served_models` | Scored | Errors | Budget skips | `truncated` | p50 (ms) | Mean (ms) | Cost (USD) | `cost_per_deadline_grounded_usd` |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `poppler_rules` | `poppler_rules` | 10/10 | 0 | 0 | 0/10 | 0.0485 | 0.0461 | $0 | $0 |
| `clairic_flash_text` | `clairic-flash` | 10/10 | 0 | 0 | 8/10 | 791.7225 | 814.126 | $0.0026781 | — |
| `clairic_flash_pdf` | `clairic-flash` | 10/10 | 0 | 0 | 3/10 | 1,384.6395 | 1,332.6231 | $0.0154995 | $0.003874875 |
| `clairic_27b_text` | `clairic-27b` | 10/10 | 0 | 0 | 4/10 | 1,292.2175 | 1,710.7563 | $0.00646824 | — |
| `clairic_27b_pdf` | `clairic-27b` | 10/10 | 0 | 0 | 3/10 | 2,343.7315 | 3,054.6622 | $0.0371628 | $0.0123876 |
| `gpt6_luna_text` | `openai/gpt-6-luna` | 10/10 | 0 | 0 | 0/10 | 2,865.385 | 2,778.9573 | $0.0014059 | $0.000351475 |

| Arm | Input tokens | Output tokens | State tokens | Image tokens | Schema tokens | `passes` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `poppler_rules` | 0 | 0 | 0 | 0 | 0 | 0 |
| `clairic_flash_text` | 26,781 | 401 | 2,948 | 0 | 12,041 | 184 |
| `clairic_flash_pdf` | 154,995 | 478 | 0 | 29,099 | 9,500 | 185 |
| `clairic_27b_text` | 26,951 | 375 | 2,948 | 0 | 12,211 | 153 |
| `clairic_27b_pdf` | 154,845 | 451 | 0 | 29,099 | 9,350 | 175 |
| `gpt6_luna_text` | 8,398 | 1,074 | — | — | — | — |

Latency covers each evaluation after fixture preparation. Usage totals cover ten observations per numeric cell. The runner recorded input and output token counts for Luna. Cost per grounded deadline is undefined when an arm grounded zero deadlines. These counts describe one run on the ten synthetic documents.


---

## Stage 3.4: Fixed Text-Only Clairic & OpenRouter Extractions Sweep

Stage 3.4 ran on 2026-12-01 at `8ee5e7c5f1cc6fa8cb6c9ac45fa282eccaec7d17` on the same ten Poppler texts (`corpus.py`). It removes `evidence_quote` (relying on native `span`s where returned), passes `"source_only": false` and neutral bilingual instructions on Clairic (bypassing the `printed_temporal` regex trigger that forced literal-substring mode and English-only date parsing in Stage 3.3), compares separate `due_date` + `due_time` vs a `due_datetime` ablation, and evaluates seven OpenRouter `/api/alpha/extractions` text models.

### Smoke gate and spend

- **Smoke gate (`v2-smoke/`):** 3 cases × 13 V2 arms = **39/39** scored (`HTTP 200`, `0` errors, `0` budget skips, `0/39` truncated), settled **$0.003884962** against a `$0.02` cap.
- **Full matrix (`v2-live-8ee5e7c/`):** 10 cases × 13 V2 arms = **130/130** scored (`0` errors, `0` budget skips, `0/130` truncated), settled **$0.013129068** against a `$0.05` cap.
- **Combined Stage 3.4 spend:** **$0.017014030** across `169/169` settled calls. Source artifacts are `report.json` and `spend-ledger.json` in `v2-smoke/` and `v2-live-8ee5e7c/` under the Issue 84 artifact directory.

### Root cause fixed in Clairic text-only (`source_only: false`)

In Stage 3.3, field instructions containing `"explicit"` and `"printed"` matched `printed_temporal.explicit_fields()` on Cloudflare's server (`clairic_runtime/printed_temporal.py`), silently rewriting `due_date` and `due_time` into `source_only: true` text fields with an English-only normalizer (`invalid_printed_temporal` + `truncated: true`). Passing `"source_only": false` and clean instructions routes `date`, `time`, and `datetime` to Clairic's trained temporal readout head in one shared pass:

- `truncated` dropped from `8/10` (`clairic_flash_text`) and `4/10` (`clairic_27b_text`) to **`0/10`** across all four V2 Clairic arms, with zero `invalid_printed_temporal` failures.
- Raw `due_date` jumped from `0/6` (Flash) and `2/6` (27B) to **`6/6`** on both `clairic_flash_text_v2` and `clairic_27b_text_v2` (including all three Portuguese syllabi).
- `deadline_exact` jumped from `0/6` to **`4/6`** (`clairic_flash_text_v2`) and **`5/6`** (`clairic_27b_text_v2`), both reaching **`4/6`** `all_fields_exact`.
- However, both Clairic models still falsified deadlines on **3/4 (75%)** negative documents (the hackathon RSVP, library receipt, and municipal event flyer, abstaining only on the TBA syllabus), while `course_name` (`4/4` null) and `assessment_name` (`3/4` Flash, `4/4` 27B null) mostly abstained once `evidence_quote` was dropped.

### Accuracy, abstention, and schema ablation on the ten Poppler texts

For comparison, Stage 3.3 text baselines on the same 10 texts scored: `poppler_rules` (`1/6` grounded, `0/6` strict, `75%` neg case FPR, `$0`) and `gpt6_luna_text` (`6/6` raw `due_date` & `due_time`, `4/6` strict quote-grounded, `0/4` (`0%`) neg FPR, `2,865.39 ms` p50, `$0.0014059`).

| Arm | Schema | `due_date` / `dt` | `due_time` | `deadline_exact` | `all_fields_exact` | Date-only behavior (`pt-ementa-sem-hora-2p`) | Neg deadline FPR | Neg any-field FPR |
| --- | --- | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| `clairic_flash_text_v2` | `typed_date_time` | 6/6 | 4/6 | 4/6 | 4/6 | `due_time: null` (`p_null >= 0.5`) | 3/4 (75%) | 3/4 (75%) |
| `clairic_27b_text_v2` | `typed_date_time` | 6/6 | 5/6 | 5/6 | 4/6 | `due_time: null` (`p_null >= 0.5`) | 3/4 (75%) | 3/4 (75%) |
| `clairic_flash_text_dt` | `typed_datetime` | 2/6 strict (6/6 prefix) | — | 2/6 | 2/6 | Fabricated `T15:00:00` (`1/1`) | 3/4 (75%) | 3/4 (75%) |
| `clairic_27b_text_dt` | `typed_datetime` | 4/6 strict (6/6 prefix) | — | 4/6 | 2/6 | Fabricated `T05:00:00` (`1/1`) | 3/4 (75%) | 3/4 (75%) |
| `liquid_d12_text` | `liquid_date_text_time` | 4/6 | 3/6 24h · 6/6 printed | 4/6 | 3/6 | `due_time: null` (`p_null >= 0.5`) | 2/4 (50%) | 2/4 (50%) |
| `liquid_d12_ultra_text` | `liquid_date_text_time` | **6/6** | 3/6 24h · **6/6** printed | **6/6** | **6/6** | `due_time: null` (`p_null >= 0.5`) | **0/4 (0%)** | **0/4 (0%)** |
| `schematron_small_text` | `typed_date_time` | 2/6 | 4/6 | 2/6 | 0/6 | `due_time: "22:00"` (`0/1` null) | 4/4 (100%) | 4/4 (100%) |
| `schematron_turbo_text` | `typed_date_time` | 2/6 | 3/6 | 2/6 | 0/6 | `due_time: "22:00:00"` (`0/1` null) | 3/4 (75%) | 4/4 (100%) |
| `schematron_small_text_dt` | `typed_datetime` | 0/6 strict (`1/6` `Z`) | — | 0/6 | 0/6 | Year `1512-06-30T00:00:00Z` | 4/4 (100%) | 4/4 (100%) |
| `schematron_turbo_text_dt` | `typed_datetime` | 0/6 strict (`1/6` `Z`) | — | 0/6 | 0/6 | Year `2212-10-15T00:00:00Z` | 4/4 (100%) | 4/4 (100%) |
| `pplx_decider_text` | `text_span` | — (6/6 op. quote) | — | **6/6** | **6/6** | Exact span (`15 de dezembro de 2026`) | **0/4 (0%)** | **0/4 (0%)** |
| `pplx_decider_flash_text` | `text_span` | — (4/6 op. quote) | — | 4/6 | 4/6 | Exact span (`15 de dezembro de 2026`) | 3/4 (75%) | 4/4 (100%) |
| `scaledown_extract_text` | `text_span` | — (6/6 op. quote) | — | **6/6** | **6/6** | Exact span (`15 de dezembro de 2026`) | 1/4 (25%) | 1/4 (25%) |

**Key schema & model findings:**

1. **Tradeoff vs `gpt6_luna_text` (`liquid/d1.2-ultra` matched calendar-field recall at lower latency/cost, not higher raw accuracy):** Both `gpt6_luna_text` (Stage 3.3) and `liquid_d12_ultra_text` (Stage 3.4) recovered all four calendar-relevant fields (`course_name`, `assessment_name`, `due_date`, `due_time`) across all six positives (`6/6`) with `0/4 (0%)` negative FPR under their respective schemas. `gpt6_luna_text` also returned normalized 24-hour `due_time` (`6/6`), losing `2/6` strict grounding solely on minor `evidence_quote` edits (inserting `"—"` in a table row; capitalizing `"O"` mid-sentence). Because `liquid/d1.2-ultra` rejects `time` and `datetime` field types on OpenRouter's alpha Extractions route, `due_time` ran as `text`: `3/6` matched 24-hour `HH:MM` directly and `6/6` returned exact localized clock strings (`"23:59"`, `"6:30 PM"`, `"14:30"`, `"18h30"`, `"19h00"`, and literal `null` on `pt-ementa-sem-hora-2p`), scored via the permissive substring check in [`scoring.py`](scoring.py#L169-L179) and verified complete in raw outputs. Where `liquid/d1.2-ultra` excelled was native character spans (`6/6` `assessment_name` & `due_date`, `5/5` timed `due_time`), calibrated `p_null >= 0.833`, `544.33 ms` p50 (`~5.3×` faster than Luna), and `$0.000226968` total (`~6.2×` cheaper).
2. **`perplexity/pplx-decider-v1.3:free` is a strong verbatim span selector at `$0`:** Scored **6/6** `all_fields_exact` (exact Unicode spans for all three fields on all six positives, including the wrapped `04/12/2026 às\n19h00`), **0/4 (0%)** negative FPR, `1` pass per document (`10` total), and `472.15 ms` p50. It returns raw passage strings rather than normalized ISO dates/times, and zero billing is tied to the tested `:free` route.
3. **`due_datetime` hurt every model that supported it:** Packing date and time into `datetime` lowered accuracy (`clairic-flash` `4/6 → 2/6`, `clairic-27b` `5/6 → 4/6` deadline / `4/6 → 2/6` all-fields), caused both Clairic models to fabricate clock times on the date-only Portuguese syllabus (`15:00:00` and `05:00:00`), and caused Schematron to emit ungrounded `Z` / `-05:00` / `-07:00` / `-03:00` offsets alongside year corruptions (`0/6` strict). Separate `due_date` + `due_time` (at identical `1` typed pass cost in Clairic) is strictly preferable.
4. **Schematron v2 and ScaleDown caveats:** `schematron-v2-small` and `turbo` suffered frequent year corruptions (`2641`, `1112`, `1512`, `0412`) and `75%–100%` negative FPR (`0/6` `all_fields_exact`). `scaledown/extract` reached `6/6` on `text_span`, but averaged `11.96 s` (`8.20 s` p50) and returned the literal string `"null"` instead of JSON `null` on `neg-pt-ementa-sem-prazos`.

### Architectural boundaries & reopen triggers

- **Scope boundary (`liquid/d1.2-ultra` & `pplx-decider-v1.3`):** Record `liquid/d1.2-ultra` as a **single-deadline extractor with source spans**, not a general multi-deadline syllabus parser or verifier. Under OpenRouter's alpha Extractions schema, Liquid lacks `list(object)`, `list(date)`, and `time`; multi-assessment pairing, completeness across 5–15 item syllabi, revision precedence across documents, and downstream time normalization remain untested beyond these `n=10` synthetic single-deadline cases. Keep `gpt-6-luna` as sole reader/planner for now and park Clairic, Schematron, and ScaleDown.
- **Concrete triggers to reopen (`#83` / `#15`):** Only run a multi-deadline stress test (`liquid/d1.2-ultra` + `pplx-decider-v1.3` vs `gpt-6-luna` on `#83` fixtures) if a representative `#82` or `#47` replay trace demonstrates one of:
  1. **Planning error:** Luna receives authoritative pages and omits or misassigns a deadline that alters the student's study plan.
  2. **Citation-verifier churn:** Luna's minor quote punctuation/casing edits cause strict citation checks (`validateSourceCitation` in `src/cold-start-context.mjs`, which normalizes whitespace and Markdown emphasis but preserves case and punctuation) to drop correct deadlines or spend extra turns — targeting `pplx-decider-v1.3` as a passage selector still checked by the deterministic verifier.
  3. **Bulk ingestion / `Pesquisa` bottleneck:** Repeated multi-page reads dominate replay latency or miss official amendments — evaluating `liquid/d1.2-ultra` or `pplx-decider-v1.3` for authoritative-page recall and total end-to-end replay time (including fallback).

### Completion, latency, and usage (Stage 3.4)

| Arm | `served_models` | Scored / Err / Trunc | p50 (ms) | Mean (ms) | Input / Output tokens | `passes` | Cost (USD) | `cost_per_deadline_exact_usd` |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `clairic_flash_text_v2` | `clairic-flash` | 10/10 · 0 · 0/10 | 600.10 | 654.47 | 17,486 / 141 | 86 | $0.0017486 | $0.00043715 |
| `clairic_27b_text_v2` | `clairic-27b` | 10/10 · 0 · 0/10 | 1,039.23 | 2,632.21 | 17,186 / 117 | 63 | $0.00412464 | $0.000824928 |
| `clairic_flash_text_dt` | `clairic-flash` | 10/10 · 0 · 0/10 | 614.68 | 635.75 | 16,786 / 141 | 86 | $0.0016786 | $0.0008393 |
| `clairic_27b_text_dt` | `clairic-27b` | 10/10 · 0 · 0/10 | 1,305.92 | 7,867.31 | 16,786 / 117 | 63 | $0.00402864 | $0.00100716 |
| `liquid_d12_text` | `liquid/d1.2-20261116` | 10/10 · 0 · 0/10 | 509.28 | 527.88 | 5,404 / 0 | — | $0.00010808 | $0.00002702 |
| `liquid_d12_ultra_text` | `liquid/d1.2-ultra-20261116` | 10/10 · 0 · 0/10 | 544.33 | 541.12 | 5,404 / 0 | — | $0.000226968 | $0.000037828 |
| `schematron_small_text` | `inference-net/schematron-v2-small-20260902` | 10/10 · 0 · 0/10 | 811.91 | 732.42 | 3,194 / 572 | — | $0.00029126 | $0.00014563 |
| `schematron_turbo_text` | `inference-net/schematron-v2-turbo-20260902` | 10/10 · 0 · 0/10 | 660.66 | 740.68 | 3,313 / 635 | — | $0.00019464 | $0.00009732 |
| `schematron_small_text_dt` | `inference-net/schematron-v2-small-20260902` | 10/10 · 0 · 0/10 | 604.88 | 619.91 | 3,194 / 556 | — | $0.00028758 | — |
| `schematron_turbo_text_dt` | `inference-net/schematron-v2-turbo-20260902` | 10/10 · 0 · 0/10 | 648.08 | 665.55 | 3,313 / 629 | — | $0.00019374 | — |
| `pplx_decider_text` | `perplexity/pplx-decider-v1.3-20261112` | 10/10 · 0 · 0/10 | 472.15 | 473.69 | 4,878 / 30 | 10 | $0 | $0 |
| `pplx_decider_flash_text` | `perplexity/pplx-decider-flash-v1.3-20261112` | 10/10 · 0 · 0/10 | 356.90 | 435.27 | 4,878 / 30 | 10 | $0 | $0 |
| `scaledown_extract_text` | `scaledown/extract-20260928` | 10/10 · 0 · 0/10 | 8,203.08 | 11,962.75 | 6,158 / 0 | — | $0.00024632 | $0.000041053 |

### Standardization contract for future extraction & agentic-tool comparisons

1. **Frozen input & stage separation:** Pin every document by PDF SHA-256 and pass identical `pdftotext -layout -enc UTF-8` text across text arms; evaluate OCR/page retrieval separately from field extraction so parsing gains aren't conflated with extraction accuracy.
2. **Raw-vs-recovered separation:** Never rescue null or malformed typed outputs with regexes; score normalized 24-hour times separately from localized text spans, `p_null` calibration separately from literal nulls, and deadline-field negative FPR separately from metadata-field FPR.
3. **Comparable telemetry & budget controls:** Record `served_model`, `served_provider`, `truncated`, `passes`, token counts, p50/mean latency, and cost per exact outcome via a durable spend ledger outside `.git/`, gated by a small smoke check before full matrices.
4. **Multi-deadline & agentic-tool readiness:** Document per-provider schema limits upfront (e.g., no `time`/`datetime`/`list(object)` on Liquid alpha) and audit instructions for hidden server triggers (`printed_temporal`'s `"explicit"`/`"printed"` keywords). When testing multi-item syllabi (`#83`) or an agentic extraction tool inside `#15`/`#48`, score complete `(assessment, date, time, page_span)` tuples, omitted-assessment recall, wrong-item pairing, false additions, and end-to-end replay latency/cost including fallback and tool round-trips.
