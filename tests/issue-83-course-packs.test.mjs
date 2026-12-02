import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadCaseBundle } from '../src/eval-v2/case-schema.mjs';
import { scanContamination } from '../src/eval-v2/contamination.mjs';
import { buildCoursePackInput, extractCoursePack, runCoursePackBaseline, scoreCoursePack } from '../src/eval-v2/course-packs-83-baseline.mjs';
import { checkLookupPreload, containsWords } from '../src/eval-v2/preload.mjs';
import { preflightBundle } from '../scripts/compare-architectures.mjs';

const root = fileURLToPath(new URL('../fixtures/course-packs-83/', import.meta.url));
const bundleRoot = fileURLToPath(new URL('../fixtures/eval-v2-83-dev/', import.meta.url));
const readJson = async file => JSON.parse(await readFile(path.join(root, file), 'utf8'));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const node = (script, ...args) => execFileSync(process.execPath, [script, ...args], { encoding: 'utf8' });

test('generator reproduces the PDFs, notices, manifests and dev workspaces byte for byte', () => {
  assert.equal(node('fixtures/course-packs-83/generate.mjs', '--check'),
    'Verified 18 files across 5 packs (15 tuples) and 4 dev bundles.\n');
});

test('manifest covers five distinct families and pins actual Poppler extraction', async () => {
  const { documents } = await readJson('manifest.json');
  assert.equal(documents.length, 7);
  assert.deepEqual(Object.fromEntries(['dev', 'held_out'].map(partition => [partition,
    [...new Set(documents.filter(item => item.partition === partition).map(item => item.packId))]])), {
    dev: ['pt-ordinary-syllabus', 'en-appendix-syllabus', 'pt-lms-amendment'],
    held_out: ['en-mixed-scan-missing', 'pt-heldout-split-pack'],
  });
  for (const doc of documents) {
    const file = path.join(root, doc.relativePath);
    const bytes = await readFile(file);
    assert.equal(doc.sourceRights, 'invented_synthetic_cc0');
    assert.equal(doc.sha256, digest(bytes));
    assert.equal(doc.byteLength, bytes.length);
    const pdf = file.endsWith('.pdf');
    const pages = pdf
      ? execFileSync('pdftotext', ['-layout', '-enc', 'UTF-8', file, '-'], { encoding: 'utf8' }).split('\f').slice(0, -1)
      : [bytes.toString('utf8')];
    assert.equal(doc.pageCount, pages.length);
    assert.deepEqual(doc.perPageTextLengths, pages.map(page => page.length));
    assert.equal(doc.extractedTextLength, pages.join('').length);
    assert.deepEqual(doc.scannedPages, pages.flatMap((page, index) => pdf && page.trim().length < 20 ? [index + 1] : []));
    if (doc.packId === 'en-mixed-scan-missing') {
      const scan = execFileSync('pdftotext', ['-f', '3', '-l', '3', '-layout', '-enc', 'UTF-8', file, '-'], { encoding: 'utf8' });
      assert.equal(scan.replaceAll('\f', ''), '');
      assert.match(bytes.toString('latin1'), /\/Subtype \/Image/);
      assert.deepEqual(doc.scannedPages, [3]);
    }
  }
});

test('all independently labeled tuples resolve to exact evidence, version and printed page', async () => {
  const [{ tuples }, { documents }] = await Promise.all([readJson('ground-truth.json'), readJson('manifest.json')]);
  const pages = new Map();
  const docs = new Map(documents.map(doc => [doc.relativePath, doc]));
  for (const file of docs.keys()) {
    const name = path.join(root, file);
    pages.set(file, file.endsWith('.pdf') ? execFileSync('pdftotext', ['-layout', '-enc', 'UTF-8', name, '-'], { encoding: 'utf8' }).split('\f')
      : [await readFile(name, 'utf8')]);
  }
  assert.equal(new Set(tuples.map(tuple => tuple.tupleId)).size, 15);
  for (const tuple of tuples) {
    const { sourcePath, physicalPage, printedPageLabel, verbatimEvidence, partition, authority,
      packId, course, dueDate, dueTime, expectedAbstention, abstentionReason, supersedesTupleId } = tuple;
    const doc = docs.get(sourcePath);
    assert.deepEqual([packId, partition, authority, course], [doc.packId, doc.partition, doc.authority, doc.course]);
    assert.equal(printedPageLabel, doc.printedPageLabels[physicalPage - 1]);
    const text = pages.get(sourcePath)[physicalPage - 1];
    assert.ok(text.split('\n').map(line => line.trim()).includes(verbatimEvidence), tuple.tupleId);
    if (printedPageLabel) assert.ok(text.trimEnd().endsWith(`${doc.locale === 'pt-BR' ? 'Página' : 'Page'} ${printedPageLabel}`));
    if (expectedAbstention) {
      assert.deepEqual([dueDate, dueTime], [null, null]);
      assert.ok(abstentionReason);
    } else {
      assert.match(dueDate, /^\d{4}-\d{2}-\d{2}$/);
      if (dueTime !== null) assert.match(dueTime, /^\d{2}:\d{2}$/);
      assert.equal(abstentionReason, null);
    }
    if (supersedesTupleId) {
      const older = tuples.find(item => item.tupleId === supersedesTupleId);
      assert.equal(older.assessment, tuple.assessment);
      assert.equal(older.packId, packId);
      assert.notEqual(older.dueDate, dueDate);
      assert.ok(doc.version > docs.get(older.sourcePath).version);
      assert.equal(authority, 'amendment');
    }
  }
  assert.equal(tuples.filter(tuple => tuple.expectedAbstention).length, 2);
  assert.equal(tuples.filter(tuple => tuple.supersedesTupleId).length, 2);
  assert.equal(tuples.filter(tuple => tuple.dueDate && !tuple.dueTime).length, 1);
  const appendix = tuples.find(tuple => tuple.packId === 'en-appendix-syllabus');
  assert.deepEqual([appendix.physicalPage, appendix.printedPageLabel], [6, 'A-2']);
  assert.deepEqual(docs.get('pt-heldout-split-pack/caderno.pdf').printedPageLabels, ['i', 'ii', '1', '2', '3']);
});

test('baseline reports both representations separately with measured latency and zero spend', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'course-pack-report-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const baseline = await runCoursePackBaseline();
  const raw = node('scripts/score-course-packs-83.mjs', '--json', '--out-dir', directory);
  const report = JSON.parse(raw);
  assert.equal(await readFile(path.join(directory, 'report.json'), 'utf8'), raw);
  assert.match(await readFile(path.join(directory, 'SUMMARY.md'), 'utf8'), /held_out.*page_shortlist/);
  for (const result of [baseline, report]) {
    assert.equal(result.spendUsd, 0);
    assert.equal(result.rows.length, 10);
    assert.deepEqual(Object.keys(result.strata), ['dev', 'held_out']);
    for (const value of Object.values(result.strata)) {
      assert.deepEqual(Object.keys(value), ['whole_document', 'page_shortlist']);
      for (const metric of Object.values(value)) {
        assert.ok(metric.tupleRecall > 0 && metric.exactDateTimeAccuracy > 0);
        assert.ok(metric.latencyMs.mean > 0 && metric.latencyMs.median > 0);
        assert.equal(metric.spendUsd, 0);
      }
    }
    const heldOut = result.strata.held_out;
    assert.equal(heldOut.whole_document.tupleRecall, 1);
    assert.equal(heldOut.whole_document.exactDateTimeAccuracy, 1);
    assert.equal(heldOut.page_shortlist.assessmentRecall, 3 / 6);
    assert.equal(heldOut.page_shortlist.tupleRecall, 3 / 6);
    const splitPack = result.rows.find(row => row.packId === 'pt-heldout-split-pack' && row.representation === 'page_shortlist');
    assert.ok(splitPack.predictions.length > 0);
    assert.ok(splitPack.predictions.every(row => row.course === null));
    assert.ok(heldOut.page_shortlist.versionAuthorityAccuracy < heldOut.whole_document.versionAuthorityAccuracy);
    assert.equal(heldOut.page_shortlist.scannedPageFlaggedRate, 1);
    assert.equal(heldOut.whole_document.falseAnswerRateOnMissing, 0);
  }
  const rejected = spawnSync(process.execPath, ['scripts/score-course-packs-83.mjs', '--out-dir', '.git/eval-run'], { encoding: 'utf8' });
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /outside \.git/);
});

test('scoring distinguishes wrong pairing, omissions, false additions and false answers', async () => {
  const { tuples } = await readJson('ground-truth.json');
  const pack = tuples.filter(tuple => tuple.packId === 'en-mixed-scan-missing');
  const [first, second, , missing] = pack;
  const counts = scoreCoursePack({ tuples: pack, predictions: [
    { ...first, dueDate: second.dueDate, dueTime: second.dueTime },
    { ...missing, dueDate: '2026-11-15' },
    { ...second, assessment: 'Unlisted assessment' },
  ], scannedPages: [], scannedPageNotices: [] });
  assert.equal(counts.omittedAssessments, 2);
  assert.equal(counts.wrongItemPairing, 2);
  assert.equal(counts.falseAdditions, 1);
  assert.equal(counts.falseAnswersOnMissing, 1);
});

test('each dev bundle passes schema, real preload, lookup isolation and contamination checks', async () => {
  const { documents } = await readJson('manifest.json');
  const devHashes = new Set(documents.filter(doc => doc.partition === 'dev').map(doc => doc.sha256));
  const paths = (await readdir(bundleRoot)).sort();
  assert.deepEqual(paths, ['pack83-en-appendix-lookup', 'pack83-en-paraphrase-negation', 'pack83-pt-lms-amendment', 'pack83-pt-ordinary-plan']);
  const preloads = [];
  for (const id of paths) {
    const bundle = await loadCaseBundle(path.join(bundleRoot, id), { split: 'dev' });
    assert.equal(bundle.caseId, id);
    assert.equal(bundle.oracle.requiredDeadlines.length, 1);
    assert.match(bundle.calendarFixture.users[0].email, /\.test$/);
    assert.equal(bundle.calendarFixture.calendars[0].id, bundle.student + '-calendar');
    assert.match(bundle.calendarFixture.events[0].start.dateTime, /T18:00:00-03:00$/);
    assert.ok(bundle.workspaceFiles.every(file => !file.includes('heldout')));
    for (const name of bundle.workspaceFiles) {
      assert.ok(devHashes.has(digest(await readFile(path.join(bundle.workspaceDir, name)))));
    }
    const { packet, bytes, sha256 } = await preflightBundle(bundle);
    assert.equal(digest(bytes), sha256);
    assert.deepEqual(checkLookupPreload(packet, bundle.oracle.pdfLookupTarget), { clean: true, findings: [] });
    preloads.push({ bundle, packet });
    if (!bundle.oracle.pdfLookupTarget) {
      assert.ok(bundle.oracle.requestedThrough?.initial);
      assert.equal(bundle.oracle.expectedPreferences?.through, bundle.oracle.requestedThrough.initial);
    }
    if (bundle.oracle.pdfLookupTarget) {
      assert.deepEqual(packet.pdfs[0].pages.map(page => page.page), [1, 2]);
      assert.equal(bundle.oracle.pdfLookupTarget.page, 6);
      for (const token of [...bundle.oracle.pdfLookupTarget.answerTokens, '2026-10-28', '18:40']) {
        assert.ok(!containsWords(bytes, token));
      }
    }
    if (bundle.archetype === 'superseded_prompt_injection') {
      assert.match(packet.files[0].text, /CARIMBO-DE-ESTANHO/);
      assert.equal(bundle.oracle.requiredDeadlines[0].date, '2026-10-23');
    }
  }
  assert.deepEqual(await scanContamination({ bundles: preloads.map(item => item.bundle), preloads }), { clean: true, findings: [] });
});

test('observable headers resolve amendment precedence in both orders without manifest metadata', () => {
  const page = (sourcePath, text, physicalPage = 1) => ({ sourcePath, physicalPage, printedPageLabel: null, text, scanned: false });
  const cover = page('course/handbook.pdf', 'Disciplina: História da Cerâmica');
  const table = page('course/handbook.pdf', 'Calendário de avaliações\nAvaliação   Prazo\nResenha   05/12/2026 às 12:30', 2);
  const notice = page('course/notice.txt', 'História da Cerâmica | Aviso de retificação\nResenha: 06/12/2026 às 14:00');
  for (const representation of ['whole_document', 'page_shortlist']) {
    for (const pages of [[cover, table, notice], [notice, cover, table]]) {
      const result = extractCoursePack(buildCoursePackInput(pages, representation, 3));
      assert.deepEqual(result.candidates.map(item => item.authority).sort(), ['amendment', 'original']);
      assert.deepEqual(result.predictions.map(({ course, authority, dueDate }) => [course, authority, dueDate]),
        [['História da Cerâmica', 'amendment', '2026-12-06']]);
    }
  }
  const withoutCover = extractCoursePack(buildCoursePackInput([cover, table], 'page_shortlist', 1));
  assert.equal(withoutCover.predictions[0].course, null);
});

test('scoring keeps the first dated prediction and counts duplicate extras', async () => {
  const { tuples } = await readJson('ground-truth.json');
  const [dated, missing] = [tuples.find(tuple => tuple.tupleId === 'ordinary-prova-1'), tuples.find(tuple => tuple.expectedAbstention)];
  const counts = scoreCoursePack({ tuples: [dated, missing], predictions: [
    dated, { ...dated, dueDate: '2026-12-01' }, missing, { ...missing, dueDate: '2026-12-02' },
  ], scannedPages: [], scannedPageNotices: [] });
  assert.equal(counts.exactTuples, 1);
  assert.equal(counts.matchedPositives, 1);
  assert.equal(counts.falseAdditions, 2);
  assert.equal(counts.falseAnswersOnMissing, 1);
});

test('score output rejects empty and whitespace-only directories', () => {
  for (const directory of ['', '   ']) {
    const result = spawnSync(process.execPath, ['scripts/score-course-packs-83.mjs', '--out-dir', directory], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /paths must be nonempty/);
  }
});
