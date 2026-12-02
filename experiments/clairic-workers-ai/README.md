# Clairic syllabus extraction benchmark

Stage 3.1 measures whether the same syllabus deadline can be extracted as typed values, supported by a source quote, and left null when absent. The corpus contains six synthetic English and Brazilian Portuguese syllabi and four negative documents. The positives vary their headers, assignment descriptions, calendar tables, prose, and amendment notices. One assessment lists a date alone. The negatives include an event flyer, a library return receipt, a Portuguese registration notice, and a syllabus with dates still to be announced. [Issue #84](https://github.com/Residencia-em-IA-Challenge-2-Grupo-12/DSH-Prototype/issues/84)

## Run locally

Use Python 3.10 or newer with `requests`, plus Poppler's `pdfinfo` and `pdftotext` on `PATH`. Run these commands from the repository root.

```sh
python3 -m unittest discover -s experiments/clairic-workers-ai/tests -v
python3 experiments/clairic-workers-ai/run.py --generate-fixtures
python3 experiments/clairic-workers-ai/run.py --dry-run --arm all
python3 experiments/clairic-workers-ai/run.py --dry-run --arm v2 --budget-usd 0.05
python3 experiments/clairic-workers-ai/run.py --arm poppler_rules
```

`--arm` defaults to `poppler_rules` and can be repeated. `--arm all` selects the six original arms. `--arm v2` selects the 13 Stage 3.4 arms and can be combined with individual arm names. `--cases` accepts space- or comma-separated fixture IDs from `corpus.py`. Fixture runs generate the selected PDFs in `<out_dir>/fixtures/`. `--generate-fixtures` on its own writes the files and exits. Use `--pdf /path/to/document.pdf` for an unlabeled document. Relative paths are resolved from the invoking directory. Native arms accept PDFs of one to four pages, up to 4 MiB, and `pdfinfo` validates the page count before submission.

| Arm | Source | Model | USD / 1M input, output tokens |
| --- | --- | --- | --- |
| `poppler_rules` | Poppler text | Bilingual deadline regex | $0, $0 |
| `clairic_flash_text` | Poppler text | `@cf/cloudflare/clairic-flash` | $0.10, $0 |
| `clairic_flash_pdf` | PDF bytes | `@cf/cloudflare/clairic-flash` | $0.10, $0 |
| `clairic_27b_text` | Poppler text | `@cf/cloudflare/clairic` | $0.24, $0 |
| `clairic_27b_pdf` | PDF bytes | `@cf/cloudflare/clairic` | $0.24, $0 |
| `gpt6_luna_text` | Poppler text | `openai/gpt-6-luna` via OpenRouter | $0.10, $0.50 fallback |

Every text arm receives the same UTF-8 `pdftotext -layout -enc UTF-8` output from the same PDF snapshot. Workers AI uses nullable fields with short bilingual instructions for each field and requests `state_text`. Luna uses strict JSON Schema through OpenRouter and uses `usage.cost` when available. Each document's page count and PDF and text SHA-256 hashes appear in the report.

## Stage 3.4 text sweep

The V2 arms request course and assessment names plus the deadline fields below. Workers AI sets `source_only: false` on typed temporal fields and uses bilingual instructions that avoid the `printed_temporal` triggers. The OpenRouter arms use `/api/alpha/extractions` with field specs containing only `type` and `instructions`.

| Arm | Backend | Model | Deadline fields | USD / 1M input, output tokens |
| --- | --- | --- | --- | --- |
| `clairic_flash_text_v2` | Workers AI | `clairic-flash` | Date + time | $0.10, $0 |
| `clairic_27b_text_v2` | Workers AI | `clairic` | Date + time | $0.24, $0 |
| `clairic_flash_text_dt` | Workers AI | `clairic-flash` | Datetime | $0.10, $0 |
| `clairic_27b_text_dt` | Workers AI | `clairic` | Datetime | $0.24, $0 |
| `liquid_d12_text` | OpenRouter | `liquid/d1.2` | Date + time text | $0.02, $0 |
| `liquid_d12_ultra_text` | OpenRouter | `liquid/d1.2-ultra` | Date + time text | $0.042, $0 |
| `schematron_small_text` | OpenRouter | `inference-net/schematron-v2-small` | Date + time | $0.05, $0.23 |
| `schematron_turbo_text` | OpenRouter | `inference-net/schematron-v2-turbo` | Date + time | $0.03, $0.15 |
| `schematron_small_text_dt` | OpenRouter | `inference-net/schematron-v2-small` | Datetime | $0.05, $0.23 |
| `schematron_turbo_text_dt` | OpenRouter | `inference-net/schematron-v2-turbo` | Datetime | $0.03, $0.15 |
| `pplx_decider_text` | OpenRouter | `perplexity/pplx-decider-v1.3:free` | Deadline passage | $0, $0 |
| `pplx_decider_flash_text` | OpenRouter | `perplexity/pplx-decider-flash-v1.3:free` | Deadline passage | $0, $0 |
| `scaledown_extract_text` | OpenRouter | `scaledown/extract` | Deadline passage | $0.04, $0 |

## Credentials and budget

Paid Workers AI arms use `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`. Luna and all OpenRouter Extractions arms, including free models, use `OPENROUTER_API_KEY`. Values can come from the repository `.env`, then `--env-file`, then the process environment in increasing precedence. Dry runs and `poppler_rules` require no credentials.

`--out-dir` defaults to `.runtime/clairic-workers-ai/` at the repository root. The output directory and artifact destinations are checked after resolving symlinks and `..` and are refused if they resolve inside `.git`. `--dry-run` writes `dry-run.json` and checks the estimated total against `--budget-usd` (default `$0.15`). Estimates use UTF-8 request size, a Workers AI PDF allowance per page, two Workers AI passes, and Luna's requested output cap. Paid OpenRouter Extractions estimates use twice the UTF-8 payload size as input tokens and 256 output tokens where priced. Free arms estimate zero. Usage can differ from the estimate.

For paid runs, preflight includes `spend-ledger.json` from earlier invocations in the same output directory. Before each call, the runner saves the reservation and checks the remaining budget. It replaces the reservation with the usage-based charge when available and retains the reservation if a request fails or usage is missing. Calls that exceed the remaining estimate budget are skipped. Actual charges can exceed their reservations, so the budget governs admission to each call. A dry run and the deterministic arm do not add spend entries.

## Read the report

`report.json` includes the fixture oracle, per-case raw values, successful Workers AI `result` objects or OpenRouter response bodies, and arm summaries. Failed HTTP responses and unsuccessful Cloudflare envelopes record a sanitized diagnostic of up to 240 characters, including available provider codes and messages. Summaries include served model IDs and provider names when reported, truncation counts, latency p50 and mean, input/output/state/image/schema tokens, passes, and total known cost. Request errors and budget skips have separate counts.

- **Raw typed exact match** compares the returned `value` with the oracle. A raw `due_time` of `23:59:00` matches the expected `23:59`. When the oracle lacks a time, only a literal null matches. The record preserves the raw value, and scoring uses it as the sole source of typed answers.
- **Quote grounding** reports both `quote_verbatim` and `quote_normalized`. The latter collapses runs of whitespace in the quote and source. `operative_quote` requires a normalized match that contains the oracle's printed deadline. Text arms check the oracle page in Poppler text. Native PDF arms check returned `state_text` and use the Poppler page when that state is missing or blank. `evidence_span_exact` compares the raw quote with the exact `state_text[start:end]` slice using zero-based half-open offsets.
- **Grounded positives** are counted as `deadline_grounded` when both typed date and time match and the operative quote passes. `strict_all_fields_grounded` also requires exact course and assessment names. The summary reports cost per result for each metric when that metric has at least one success and all attempted charges are known.
- **Abstention** reports literal `raw_value_null`, observed `p_null >= 0.5`, and false-positive rate per field on the four negatives and separately for `due_time` on the no-time positive. A negative case is a false positive if any raw value is non-null. Missing probabilities are counted as unobserved.

V2 reports `deadline_exact` and `all_fields_exact` using each arm's deadline schema. Datetime scoring tracks timezone-free matches, the `Z` variant, date prefixes, and invented times on date-only cases. Liquid checks the time text against the source deadline. Deadline-passage arms require an operative quote on the oracle page. V2 also reports native span metrics and the fraction of negatives with any non-null deadline field.

The rules baseline takes the first physical line containing a generic bilingual deadline cue and a recognizable date, then extracts any time on that line. It leaves both name fields null. On this corpus it grounds 1/6 deadlines and 0/6 strict all-field records. It misses deadlines in tables and wrapped prose, selects superseded dates, and fires on 3/4 negatives. Offline verification uses generated fixtures and mocked responses. Live extraction quality, served model versions, and billed usage remain unobserved.
