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
