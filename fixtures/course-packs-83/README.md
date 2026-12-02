# Issue #83 bilingual course packs

Five invented course families cover ordinary schedules, appendix lookup, amendments, repeated titles across tracks, and missing deadlines. All material is CC0 and uses invented identities and reserved `.test` addresses.

| Family | Partition | Language | Documents | Features |
| --- | --- | --- | --- | --- |
| `pt-ordinary-syllabus` | dev | PT-BR | 2-page PDF | Three weighted assessments |
| `en-appendix-syllabus` | dev | English | 7-page PDF | Authoritative deadline on physical page 6, printed A-2 |
| `pt-lms-amendment` | dev | PT-BR | 1-page PDF and LMS notice | Version change and an untrusted footer |
| `en-mixed-scan-missing` | held_out | English | 3-page PDF | Separate Lab and Lecture entries, a missing date and a raster worksheet |
| `pt-heldout-split-pack` | held_out | PT-BR | 5-page PDF and instructor notice | Roman and Arabic labels, an amended deadline, a date without a time and a missing date |

[Manifest](manifest.json) pins the seven documents by SHA-256. PDFs range from 1 to 7 physical pages and from 440 to 2,044 extracted characters per document. The text notices have 279 and 471 characters. Text lengths count JavaScript UTF-16 code units, including layout whitespace and excluding the page separator. Each text notice is one logical page with a null printed label. The mixed PDF's third page has an uncompressed grayscale image and zero extractable characters. The baseline flags PDF pages with fewer than 20 non-edge-whitespace characters and performs no OCR.

[Ground truth](ground-truth.json) records all 15 assessment tuples, including both superseded versions and two expressly undated items. Each tuple identifies the exact evidence line, document authority, physical page, and printed label where one exists. Track names disambiguate repeated assessment titles. A date without a stated clock time has a null time and remains a positive example. `held_out` is reserved for scoring by whole family. Freeze extraction rules and page-ranker settings on `dev` before comparing held-out results. Only dev documents appear in [the Eval v2 dev bundles](../eval-v2-83-dev/). This corpus partition is distinct from Eval v2's external sealed split.

## Reproduce

Use the repository's Node 24 and Poppler (`pdftotext` and `pdfinfo`).

```sh
export PATH="$PWD/node_modules/.bin:$PATH"
node fixtures/course-packs-83/generate.mjs --check
node scripts/score-course-packs-83.mjs
node scripts/score-course-packs-83.mjs --json
node scripts/compare-architectures.mjs --dry-run --cases pack83-pt-ordinary-plan,pack83-en-appendix-lookup,pack83-pt-lms-amendment,pack83-en-paraphrase-negation
```

Use `--write` to regenerate documents, manifests and dev bundles. The generator verifies evidence against real `pdftotext -layout -enc UTF-8` output and `--check` compares each generated file byte for byte. The scorer can write `report.json` and `SUMMARY.md` with `--out-dir`.

## Comparable inputs and scoring

- `whole_document` passes every physical page in document order, with source identity, version, printed label where extracted, and a scan flag.
- `page_shortlist` ranks the same non-scan pages by distinct token overlaps with a fixed bilingual assessment-calendar query. It retains the top two pages per pack, breaking ties by manifest order and physical page. Scan notices survive selection. This ranks already-extracted text, so it includes the full Poppler cost.
- Both arms use the same small extractor. It reads assessment rows under recognized column headers and date-bearing label-value lines, and preserves raw date/time spans beside normalized values. The latest document version containing an assessment takes precedence. JSON retains all emitted candidates, selected predictions, and the specific pages available to each arm.
- Tuple recall requires the complete authoritative assessment, exact date and time, evidence line, and page citation. Assessment recall counts recovered dated identities. Both recall metrics, exact date/time, authority, and citation use all authoritative dated labels as the denominator. Citation checks filename, physical page, and printed label. Wrong pairing counts candidate date/time matches to a different assessment. A false addition is an unannotated assessment identity. The false-answer rate uses explicitly undated items. Scan flag rate uses the annotated scan count. Metrics with no eligible examples are null. Timing includes Poppler, page selection, and extraction. Neither representation has model spend.
