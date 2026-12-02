import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractPdfPages, isScan } from '../../fixtures/course-packs-83/pdf-text.mjs';

const defaultRoot = fileURLToPath(new URL('../../fixtures/course-packs-83/', import.meta.url));
const partitions = ['dev', 'held_out'];
const representations = ['whole_document', 'page_shortlist'];
const shortlistQuery = 'assessment deadlines deadline schedule submission evaluation avaliação avaliações data prazo calendário entrega agenda retificação';
const canonical = text => text.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');
const words = text => new Set(canonical(text).match(/[\p{L}\p{N}]+/gu));
const queryTerms = words(shortlistQuery);
const identity = ({ course, assessment }) => JSON.stringify([course == null ? null : canonical(course), canonical(assessment)]);
const amendmentHeading = /(?:^|[^\p{L}])(?:amendment|addendum|errata|retifica[cç][aã]o)(?:$|[^\p{L}])/iu;
const replacementNotice = /\b(?:substitui|replaces|supersedes) (?:a data|o prazo|the (?:date|deadline|schedule))\b/iu;

function visibleCourse(lines) {
  const headers = lines.slice(0, 3);
  for (const header of headers) {
    const label = /^(?:course|disciplina)\s*:\s*(.+)$/i.exec(header);
    if (label) return label[1];
    const [title, detail] = header.split(/\s+\|\s+/, 2);
    if (detail && (amendmentHeading.test(detail) || /^(?:campus local time|horário de)/iu.test(detail))) return title;
  }
  // A cover can name the course immediately above its institution and course code.
  return headers[1] && /\|\s*[A-Z]{2,8}[- ]\d{2,4}\s*(?:\||$)/.test(headers[1]) ? headers[0] : null;
}
const months = new Map([
  'january february march april may june july august september october november december',
  'janeiro fevereiro março abril maio junho julho agosto setembro outubro novembro dezembro',
].flatMap(language => language.split(' ').flatMap((month, index) => [[month, index + 1], [month.slice(0, 3), index + 1]])));
const dateFormats = [
  [/\b(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})\b/u, false],
  [/\b(?<day>\d{1,2})\/(?<month>\d{1,2})\/(?<year>\d{4})\b/u, false],
  [/\b(?<day>\d{1,2})(?: de)? (?<month>\p{L}+)(?: de)? (?<year>\d{4})\b/iu, true],
  [/\b(?<month>\p{L}+) (?<day>\d{1,2}),? (?<year>\d{4})\b/iu, true],
];
const clock = /\b(?<hour>\d{1,2})[:h](?<minute>[0-5]\d)(?:\s*(?<meridiem>[ap]m))?\b/i;
const missing = new Set(['tbd', 'tba', 'a definir']);
const pad = value => String(value).padStart(2, '0');

function deadline(value) {
  for (const [format, namedMonth] of dateFormats) {
    const match = format.exec(value);
    if (!match) continue;
    const { year, month, day } = match.groups;
    const monthNumber = namedMonth ? months.get(month.toLowerCase()) : Number(month);
    if (!monthNumber) continue;
    const dueDate = `${year}-${pad(monthNumber)}-${pad(day)}`;
    const instant = new Date(dueDate);
    if (!Number.isFinite(+instant) || instant.toISOString().slice(0, 10) !== dueDate) continue;
    const time = clock.exec(value);
    let dueTime = null;
    if (time) {
      const { hour, minute, meridiem } = time.groups;
      const hours = Number(hour);
      if (meridiem ? hours >= 1 && hours <= 12 : hours <= 23) {
        dueTime = `${pad(meridiem ? hours % 12 + (meridiem.toLowerCase() === 'pm' ? 12 : 0) : hours)}:${minute}`;
      }
    }
    return { dueDate, dueTime, rawDate: match[0], rawTime: time?.[0] ?? null };
  }
  return missing.has(canonical(value)) ? { dueDate: null, dueTime: null, rawDate: null, rawTime: null } : null;
}

function parsePage(page, course, authority) {
  const candidates = [];
  let table;
  for (const rawLine of page.text.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const cells = line.split(/ {2,}|\t+/);
    const headers = cells.map(canonical);
    const item = headers.findIndex(value => ['assessment', 'avaliação'].includes(value));
    const due = headers.findIndex(value => ['deadline', 'date and time', 'data e hora', 'prazo'].includes(value));
    if (item >= 0 && due >= 0) {
      table = { item, due, track: headers.indexOf('track'), size: cells.length };
      continue;
    }
    let assessment;
    let parsed;
    if (table && cells.length === table.size) {
      assessment = table.track < 0 ? cells[table.item] : `${cells[table.track]} / ${cells[table.item]}`;
      parsed = deadline(cells[table.due]);
    } else {
      table = undefined;
      const field = /^([^:]+):\s+(\S.*)$/.exec(line);
      if (field) {
        assessment = field[1];
        parsed = deadline(field[2]);
        if (parsed?.rawDate && !field[2].startsWith(parsed.rawDate)) parsed = null;
      }
    }
    if (parsed && assessment) {
      const { sourcePath, physicalPage, printedPageLabel } = page;
      candidates.push({ course, assessment, ...parsed, sourcePath, physicalPage, printedPageLabel,
        verbatimEvidence: line, authority });
    }
  }
  return candidates;
}

async function readPackPages(root, documents) {
  const pages = [];
  for (const document of documents) {
    const { relativePath, printedPageLabels, pageCount, sha256 } = document;
    const bytes = await readFile(path.join(root, relativePath));
    if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error(`Corpus hash mismatch: ${relativePath}`);
    const pdf = relativePath.endsWith('.pdf');
    const texts = pdf ? extractPdfPages(bytes) : [bytes.toString('utf8')];
    if (texts.length !== pageCount || texts.some((text, index) => text.length !== document.perPageTextLengths[index])) {
      throw new Error(`Corpus text extraction differs: ${relativePath}`);
    }
    for (const [index, text] of texts.entries()) {
      const scanned = pdf && isScan(text);
      const printedPageLabel = pdf && !scanned ? /(?:^|\n)\s*(?:Page|Página) (\S+)\s*$/.exec(text)?.[1] ?? null : null;
      if (pdf && !scanned && printedPageLabel !== printedPageLabels[index]) {
        throw new Error(`Printed page label differs: ${relativePath} page ${index + 1}`);
      }
      pages.push({ sourcePath: relativePath, physicalPage: index + 1, printedPageLabel, text, scanned });
    }
  }
  return pages;
}

export function buildCoursePackInput(pages, representation, shortlistSize = 2) {
  if (!representations.includes(representation)) throw new Error('Unknown course-pack representation');
  if (!Number.isSafeInteger(shortlistSize) || shortlistSize < 1) throw new Error('Shortlist size must be a positive integer');
  const scannedPageNotices = pages.filter(page => page.scanned).map(({ sourcePath, physicalPage }) =>
    ({ sourcePath, physicalPage, reason: 'insufficient_extractable_text' }));
  if (representation === 'whole_document') return { pages, scannedPageNotices };
  const overlap = text => [...words(text)].filter(word => queryTerms.has(word)).length;
  const selected = pages.filter(page => !page.scanned)
    .map(page => ({ page, score: overlap(page.text) }))
    .sort((left, right) => right.score - left.score)
    .slice(0, shortlistSize);
  return { pages: selected.map(({ page }) => page), scannedPageNotices };
}

export function extractCoursePack(input) {
  const documents = Map.groupBy(input.pages.filter(page => !page.scanned), page => page.sourcePath);
  const candidates = [...documents].flatMap(([sourcePath, pages]) => {
    const linesByPage = pages.map(page => page.text.split('\n').map(line => line.trim()).filter(Boolean));
    const courses = new Map(linesByPage.map(visibleCourse).filter(Boolean).map(name => [canonical(name), name]));
    const course = courses.size === 1 ? courses.values().next().value : null;
    const amendment = amendmentHeading.test(path.basename(sourcePath)) || linesByPage.some(lines =>
      lines.slice(0, 2).some(line => amendmentHeading.test(line)) || lines.some(line => replacementNotice.test(line)));
    return pages.flatMap(page => parsePage(page, course, amendment ? 'amendment' : 'original'));
  });
  const amendments = new Set(candidates.filter(candidate => candidate.course && candidate.authority === 'amendment').map(identity));
  const predictions = candidates.filter(candidate =>
    candidate.authority === 'amendment' || !candidate.course || !amendments.has(identity(candidate)));
  return { candidates, predictions };
}

const metricKeys = ['positives', 'matchedPositives', 'exactTuples', 'exactDatesAndTimes', 'correctAuthority', 'correctCitations',
  'missingDeadlines', 'falseAnswersOnMissing', 'omittedAssessments', 'wrongItemPairing', 'falseAdditions',
  'scannedPages', 'scannedPagesFlagged'];
const equalDeadline = (left, right) => left.dueDate === right.dueDate && left.dueTime === right.dueTime;
const equalCitation = (left, right) => left.sourcePath === right.sourcePath &&
  left.physicalPage === right.physicalPage && left.printedPageLabel === right.printedPageLabel;
const pageIdentity = ({ sourcePath, physicalPage }) => JSON.stringify([sourcePath, physicalPage]);

export function scoreCoursePack({ tuples, predictions, scannedPages, scannedPageNotices }) {
  const obsolete = new Set(tuples.map(tuple => tuple.supersedesTupleId).filter(Boolean));
  const active = tuples.filter(tuple => !obsolete.has(tuple.tupleId));
  const expected = new Map(active.map(tuple => [identity(tuple), tuple]));
  const observed = Map.groupBy(predictions, identity);
  const counts = Object.fromEntries(metricKeys.map(name => [name, 0]));
  for (const [key, tuple] of expected) {
    const matches = observed.get(key) ?? [];
    const [prediction] = matches;
    if (tuple.expectedAbstention) {
      counts.missingDeadlines++;
      if (matches.some(item => item.dueDate || item.dueTime)) counts.falseAnswersOnMissing++;
      continue;
    }
    counts.positives++;
    if (!prediction?.dueDate) {
      counts.omittedAssessments++;
      continue;
    }
    counts.matchedPositives++;
    const exact = equalDeadline(prediction, tuple);
    const authoritative = prediction.sourcePath === tuple.sourcePath && prediction.authority === tuple.authority;
    const cited = equalCitation(prediction, tuple);
    if (exact) counts.exactDatesAndTimes++;
    if (authoritative) counts.correctAuthority++;
    if (cited) counts.correctCitations++;
    if (exact && authoritative && cited && prediction.verbatimEvidence === tuple.verbatimEvidence) counts.exactTuples++;
  }
  counts.falseAdditions = [...observed].reduce((sum, [key, matches]) =>
    sum + matches.length - Number(expected.has(key)), 0);
  for (const prediction of predictions) {
    const key = identity(prediction);
    if (prediction.dueDate && !equalDeadline(prediction, expected.get(key) ?? {}) &&
        active.some(tuple => identity(tuple) !== key && (prediction.course || canonical(prediction.assessment) !== canonical(tuple.assessment)) &&
          equalDeadline(prediction, tuple))) counts.wrongItemPairing++;
  }
  const flags = new Set(scannedPageNotices.map(pageIdentity));
  counts.scannedPages = scannedPages.length;
  counts.scannedPagesFlagged = scannedPages.filter(page => flags.has(pageIdentity(page))).length;
  return counts;
}

const proportion = (numerator, denominator) => denominator ? numerator / denominator : null;

function aggregate(rows) {
  const counts = Object.fromEntries(metricKeys.map(name => [name, rows.reduce((sum, row) => sum + row.counts[name], 0)]));
  const times = rows.map(row => row.latencyMs).sort((left, right) => left - right);
  const mid = Math.floor(times.length / 2);
  return {
    packs: rows.length,
    tupleRecall: proportion(counts.exactTuples, counts.positives),
    assessmentRecall: proportion(counts.matchedPositives, counts.positives),
    exactDateTimeAccuracy: proportion(counts.exactDatesAndTimes, counts.positives),
    versionAuthorityAccuracy: proportion(counts.correctAuthority, counts.positives),
    citationAccuracy: proportion(counts.correctCitations, counts.positives),
    omittedAssessments: counts.omittedAssessments, wrongItemPairing: counts.wrongItemPairing, falseAdditions: counts.falseAdditions,
    falseAnswerRateOnMissing: proportion(counts.falseAnswersOnMissing, counts.missingDeadlines),
    scannedPageFlaggedRate: proportion(counts.scannedPagesFlagged, counts.scannedPages),
    latencyMs: { mean: proportion(times.reduce((sum, time) => sum + time, 0), times.length),
      median: times.length ? (times[mid] + times[Math.floor((times.length - 1) / 2)]) / 2 : null },
    spendUsd: 0, counts,
  };
}

export async function runCoursePackBaseline({ root = defaultRoot, shortlistSize = 2 } = {}) {
  const [manifest, truth] = await Promise.all(['manifest.json', 'ground-truth.json']
    .map(async file => JSON.parse(await readFile(path.join(root, file), 'utf8'))));
  const rows = [];
  for (const packId of new Set(manifest.documents.map(document => document.packId))) {
    const documents = manifest.documents.filter(document => document.packId === packId);
    const { partition } = documents[0];
    const parseStarted = performance.now();
    const pages = await readPackPages(root, documents);
    const extractMs = performance.now() - parseStarted;
    const scannedPages = documents.flatMap(({ relativePath, scannedPages }) => scannedPages.map(physicalPage =>
      ({ sourcePath: relativePath, physicalPage })));
    for (const representation of representations) {
      const started = performance.now();
      const input = buildCoursePackInput(pages, representation, shortlistSize);
      const output = extractCoursePack(input);
      const baselineMs = performance.now() - started;
      const counts = scoreCoursePack({ tuples: truth.tuples.filter(tuple => tuple.packId === packId),
        predictions: output.predictions, scannedPages, scannedPageNotices: input.scannedPageNotices });
      rows.push({ packId, partition, representation, textExtractionMs: extractMs, baselineMs,
        latencyMs: extractMs + baselineMs, spendUsd: 0, passes: 1,
        pages: input.pages.map(({ sourcePath, physicalPage, scanned }) => ({ sourcePath, physicalPage, scanned })),
        scannedPageNotices: input.scannedPageNotices, ...output, counts });
    }
  }
  return { baseline: 'structured-line-v2', shortlistSize,
    sourceHashes: Object.fromEntries(manifest.documents.map(document => [document.relativePath, document.sha256])),
    strata: Object.fromEntries(partitions.map(partition => [partition, Object.fromEntries(representations.map(representation =>
      [representation, aggregate(rows.filter(row => row.partition === partition && row.representation === representation))]))])),
    rows, spendUsd: 0,
  };
}
