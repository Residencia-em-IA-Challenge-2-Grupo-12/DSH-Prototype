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

Both arms receive only `sourcePath`, `physicalPage`, the printed label extracted from the text, the page `text`, and the computed `scanned` flag. The manifest serves corpus grouping and integrity checks, and the scorer uses the ground-truth labels after extraction. The extractor has no access to manifest course names, version numbers, or authority labels.

- `whole_document` passes every physical page in document order.
- `page_shortlist` ranks the same non-scan pages by distinct token overlap. It retains the top two pages per pack, breaking ties by input order and physical page. Scan notices survive selection. This ranks already-extracted text, so it includes the full Poppler cost.
- Course names come from visible course labels, cover headings adjacent to a course code, or course headings paired with a timing or amendment notice. A document without visible identifying text yields a null course. Amendment headings, filenames, and explicit replacement language determine precedence over originals for the same identified course and assessment.
- Tuple recall requires the complete authoritative assessment, exact date and time, evidence line, and page citation. Assessment recall counts recovered dated identities. These metrics, exact date/time, authority and citation use all authoritative dated labels as the denominator. Wrong pairing counts date/time matches to a different assessment. The scorer counts unannotated identities and duplicate predictions as false additions. It scores the first prediction for each dated identity and checks all predictions for false answers on undated items. The scan flag rate uses the annotated scan count. Empty denominators produce null. Timing includes Poppler, page selection, and extraction. Spend is zero.

The generic schema and retrieval query were specified before held-out scoring.

- Date forms are `YYYY-MM-DD`, `DD/MM/YYYY`, `D Mon YYYY`, `Month D, YYYY`, and `D de mês de YYYY`. Time fields accept a colon or `h` separator and optional AM/PM.
- Table headers use `Assessment` or `Avaliação` with `Deadline`, `Date and time`, `Data e hora`, or `Prazo`. An optional `Track` column qualifies the assessment label. Date-bearing `label: value` lines are also supported. `TBD`, `TBA`, and `a definir` are explicit missing-date values.
- The fixed shortlist query is `assessment deadlines deadline schedule submission evaluation avaliação avaliações data prazo calendário entrega agenda retificação`.
