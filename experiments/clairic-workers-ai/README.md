# Clairic syllabus extraction benchmark

Stage 3.1 measures whether the same syllabus deadline can be extracted as typed values, supported by a source quote, and left null when absent. The corpus contains six synthetic English and Brazilian Portuguese syllabi and four negative documents. The positives vary their headers, assignment descriptions, calendar tables, prose, and amendment notices. One assessment lists a date alone. The negatives include an event flyer, a library return receipt, a Portuguese registration notice, and a syllabus with dates still to be announced. [Issue #84](https://github.com/Residencia-em-IA-Challenge-2-Grupo-12/DSH-Prototype/issues/84)

## Run locally

Use Python 3.10 or newer with `requests`, plus Poppler's `pdfinfo` and `pdftotext` on `PATH`. Run these commands from the repository root.

```sh
python3 -m unittest discover -s experiments/clairic-workers-ai/tests -v
python3 experiments/clairic-workers-ai/run.py --generate-fixtures
python3 experiments/clairic-workers-ai/run.py --dry-run --arm all
python3 experiments/clairic-workers-ai/run.py --arm poppler_rules
```

`--arm` defaults to `poppler_rules` and can be repeated. `--cases` accepts space- or comma-separated fixture IDs from `corpus.py`. Fixture runs generate the selected PDFs in `<out_dir>/fixtures/`. `--generate-fixtures` on its own writes the files and exits. Use `--pdf /path/to/document.pdf` for an unlabeled document. Relative paths are resolved from the invoking directory. Native arms accept PDFs of one to four pages, up to 4 MiB, and `pdfinfo` validates the page count before submission.

| Arm | Source | Model | USD / 1M input, output tokens |
| --- | --- | --- | --- |
| `poppler_rules` | Poppler text | Bilingual deadline regex | $0, $0 |
| `clairic_flash_text` | Poppler text | `@cf/cloudflare/clairic-flash` | $0.10, $0 |
| `clairic_flash_pdf` | PDF bytes | `@cf/cloudflare/clairic-flash` | $0.10, $0 |
| `clairic_27b_text` | Poppler text | `@cf/cloudflare/clairic` | $0.24, $0 |
| `clairic_27b_pdf` | PDF bytes | `@cf/cloudflare/clairic` | $0.24, $0 |
| `gpt6_luna_text` | Poppler text | `openai/gpt-6-luna` via OpenRouter | $0.10, $0.50 fallback |

Every text arm receives the same UTF-8 `pdftotext -layout -enc UTF-8` output from the same PDF snapshot. Workers AI uses nullable fields with short bilingual instructions for each field and requests `state_text`. Luna uses strict JSON Schema through OpenRouter and uses `usage.cost` when available. Each document's page count and PDF and text SHA-256 hashes appear in the report.

## Credentials and budget

Paid Workers AI arms use `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`. Luna uses `OPENROUTER_API_KEY`. Values can come from the repository `.env`, then `--env-file`, then the process environment in increasing precedence. Dry runs and `poppler_rules` require no credentials.

`--out-dir` defaults to `.runtime/clairic-workers-ai/` at the repository root. The output directory and artifact destinations are checked after resolving symlinks and `..` and are refused if they resolve inside `.git`. `--dry-run` writes `dry-run.json` and checks the estimated total against `--budget-usd` (default `$0.15`). Estimates use UTF-8 request size, a Workers AI PDF allowance per page, two Workers AI passes, and Luna's requested output cap. Usage can differ from the estimate.

For paid runs, preflight includes `spend-ledger.json` from earlier invocations in the same output directory. Before each call, the runner saves the reservation and checks the remaining budget. It replaces the reservation with the usage-based charge when available and retains the reservation if a request fails or usage is missing. Calls that exceed the remaining estimate budget are skipped. Actual charges can exceed their reservations, so the budget governs admission to each call. A dry run and the deterministic arm do not add spend entries.

## Read the report

`report.json` includes the fixture oracle, per-case raw values, successful Workers AI `result` objects or OpenRouter response bodies, and arm summaries. Failed HTTP responses and unsuccessful Cloudflare envelopes record a sanitized diagnostic of up to 240 characters, including available provider codes and messages. Summaries include served model IDs, truncation counts, latency p50 and mean, input/output/state/image/schema tokens, passes, and total known cost. Request errors and budget skips have separate counts.

- **Raw typed exact match** compares the returned `value` with the oracle. A raw `due_time` of `23:59:00` matches the expected `23:59`. When the oracle lacks a time, only a literal null matches. The record preserves the raw value, and scoring uses it as the sole source of typed answers.
- **Quote grounding** reports both `quote_verbatim` and `quote_normalized`. The latter collapses runs of whitespace in the quote and source. `operative_quote` requires a normalized match that contains the oracle's printed deadline. Text arms check the oracle page in Poppler text. Native PDF arms check returned `state_text` and use the Poppler page when that state is missing or blank. `evidence_span_exact` compares the raw quote with the exact `state_text[start:end]` slice using zero-based half-open offsets.
- **Grounded positives** are counted as `deadline_grounded` when both typed date and time match and the operative quote passes. `strict_all_fields_grounded` also requires exact course and assessment names. The summary reports cost per result for each metric when that metric has at least one success and all attempted charges are known.
- **Abstention** reports literal `raw_value_null`, observed `p_null >= 0.5`, and false-positive rate per field on the four negatives and separately for `due_time` on the no-time positive. A negative case is a false positive if any raw value is non-null. Missing probabilities are counted as unobserved.

The rules baseline takes the first physical line containing a generic bilingual deadline cue and a recognizable date, then extracts any time on that line. It leaves both name fields null. On this corpus it grounds 1/6 deadlines and 0/6 strict all-field records. It misses deadlines in tables and wrapped prose, selects superseded dates, and fires on 3/4 negatives. Offline verification uses generated fixtures and mocked responses. Live extraction quality, served model versions, and billed usage remain unobserved.
