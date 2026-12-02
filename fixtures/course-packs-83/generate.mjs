import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { annotations, cases, packs } from './corpus.mjs';
import { extractPdfPages, isScan } from './pdf-text.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const ascii = value => Buffer.from(value, 'ascii');
const json = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const normalize = line => line.trim().replace(/\s+/g, ' ');
const winAnsi = new Map([...Array(256).keys()].map(byte => [
  new TextDecoder('windows-1252').decode(Uint8Array.of(byte)), byte,
]));

function pdfString(value) {
  return '(' + [...value].map(char => {
    const byte = winAnsi.get(char);
    if (byte === undefined) throw new Error(`Character outside WinAnsi: ${char}`);
    if (byte < 32 || byte > 126) return '\\' + byte.toString(8).padStart(3, '0');
    return ['(', ')', '\\'].includes(char) ? '\\' + char : char;
  }).join('') + ')';
}

function stream(dictionary, bytes) {
  return Buffer.concat([ascii(`<< ${dictionary} /Length ${bytes.length} >>\nstream\n`), bytes, ascii('\nendstream')]);
}

function textPage({ heading, label, blocks }, footer) {
  const commands = [];
  const text = (value, x, y, size = 11, bold = false) => {
    commands.push(`BT /F${bold ? 2 : 1} ${size} Tf 1 0 0 1 ${x} ${y} Tm ${pdfString(value)} Tj ET`);
  };
  let y = 728;
  text(heading, 48, y, 19, true);
  y -= 32;
  for (const block of blocks) {
    if (typeof block === 'string') {
      text(block, 48, y);
      y -= 21;
      continue;
    }
    for (const [index, row] of block.rows.entries()) {
      commands.push(`q ${index === 0 ? '0.90' : '0.97'} g 42 ${y - 5} 528 20 re f Q`);
      row.forEach((value, column) => text(value, block.columns[column], y, 11, index === 0));
      y -= 22;
    }
    y -= 12;
  }
  if (y < 55) throw new Error('Page content overlaps the footer');
  text(`${footer} ${label}`, 505, 35, 9);
  return ascii(commands.join('\n'));
}

function scannedWorksheet(label) {
  const width = 240;
  const height = 310;
  const pixels = Buffer.from(Array.from({ length: width * height }, (_, index) => 241 + (index * 17 % 13)));
  const shade = (x, y, color) => { pixels[y * width + x] = color; };
  const glyphs = {
    N: [17, 25, 21, 19, 17, 17, 17], O: [14, 17, 17, 17, 17, 17, 14],
    T: [31, 4, 4, 4, 4, 4, 4], E: [31, 16, 16, 30, 16, 16, 31],
    S: [15, 16, 16, 14, 1, 1, 30], 3: [30, 1, 1, 14, 1, 1, 30],
  };
  function rasterText(value, x, y) {
    for (const [index, letter] of [...value].entries()) {
      for (const [row, mask] of glyphs[letter].entries()) {
        for (let bit = 0; bit < 5; bit++) {
          if (mask & (16 >> bit)) {
            for (let dy = 0; dy < 2; dy++) {
              for (let dx = 0; dx < 2; dx++) shade(x + index * 13 + bit * 2 + dx, y + row * 2 + dy, 55);
            }
          }
        }
      }
    }
  }
  rasterText('NOTES', 32, 28);
  rasterText(label, 199, 275);
  for (let y = 65; y < 274; y += 16) {
    for (let x = 28; x < 217; x++) shade(x, y, 154);
  }
  return stream(`/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 8`, pixels);
}

function pdf(pages, footer) {
  const objects = [
    ascii('<< /Type /Catalog /Pages 2 0 R /PageLabels 5 0 R >>'), null,
    ascii('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'),
    ascii('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'),
    ascii(`<< /Nums [${pages.map(({ label }, index) => `${index} << /P ${pdfString(label)} >>`).join(' ')}] >>`),
  ];
  const kids = [];
  for (const page of pages) {
    const pageId = objects.length + 1;
    kids.push(`${pageId} 0 R`);
    const resources = page.scan ? `/XObject << /Scan ${pageId + 2} 0 R >>` : '/Font << /F1 3 0 R /F2 4 0 R >>';
    objects.push(ascii(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << ${resources} >> /Contents ${pageId + 1} 0 R >>`));
    objects.push(stream('', page.scan ? ascii('q 510 0 0 660 51 66 cm /Scan Do Q') : textPage(page, footer)));
    if (page.scan) objects.push(scannedWorksheet(page.label));
  }
  objects[1] = ascii(`<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages.length} >>`);

  const chunks = [Buffer.from('%PDF-1.4\n%âãÏÓ\0\n', 'latin1')];
  let offset = chunks[0].length;
  const offsets = [];
  for (const [index, object] of objects.entries()) {
    const envelope = [ascii(`${index + 1} 0 obj\n`), object, ascii('\nendobj\n')];
    offsets.push(offset);
    offset += envelope.reduce((size, chunk) => size + chunk.length, 0);
    chunks.push(...envelope);
  }
  const entries = offsets.map(value => `${String(value).padStart(10, '0')} 00000 n \n`).join('');
  chunks.push(ascii(`xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n${entries}trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF\n`));
  return Buffer.concat(chunks);
}

function buildCorpus() {
  const artifacts = new Map();
  const documents = new Map();
  for (const { id: packId, partition, locale, course, documents: sources } of packs) {
    for (const { name, version, authority, pages, text } of sources) {
      const relativePath = `${packId}/${name}`;
      const footer = locale === 'pt-BR' ? 'Página' : 'Page';
      const bytes = pages ? pdf(pages, footer) : Buffer.from(text.join('\n') + '\n');
      const pageTexts = pages ? extractPdfPages(bytes) : [bytes.toString('utf8')];
      const printedPageLabels = pages ? pages.map(page => page.label) : [null];
      const scannedPages = pageTexts.flatMap((pageText, index) => pages && isScan(pageText) ? [index + 1] : []);
      if (pages && (pageTexts.length !== pages.length ||
        pages.some((page, index) => page.scan ? pageTexts[index].trim() !== '' : isScan(pageTexts[index])) ||
        pages.some((page, index) => !page.scan && !pageTexts[index].trimEnd().endsWith(`${footer} ${page.label}`)))) {
        throw new Error(`Page extraction differs from authored layout: ${relativePath}`);
      }
      const perPageTextLengths = pageTexts.map(body => body.length);
      const manifest = {
        packId, partition, locale, course, version, authority, relativePath, sha256: sha256(bytes),
        byteLength: bytes.length, pageCount: pageTexts.length, printedPageLabels,
        extractedTextLength: perPageTextLengths.reduce((sum, count) => sum + count, 0),
        perPageTextLengths, scannedPages, sourceRights: 'invented_synthetic_cc0',
      };
      documents.set(relativePath, { manifest, pageTexts, bytes });
      artifacts.set(path.join(root, relativePath), bytes);
    }
  }

  const tuples = annotations.map(([tupleId, sourcePath, physicalPage, printedPageLabel, assessment,
    dueDate, dueTime, evidence, { authority = 'original', supersedes, abstention } = {}]) => {
    const { manifest, pageTexts } = documents.get(sourcePath);
    const { packId, partition, course, printedPageLabels } = manifest;
    const lines = pageTexts[physicalPage - 1].split('\n').filter(line => normalize(line) === evidence);
    if (lines.length !== 1 || printedPageLabels[physicalPage - 1] !== printedPageLabel || manifest.authority !== authority) {
      throw new Error(`Cannot locate unique evidence on the labeled page: ${tupleId}`);
    }
    return { tupleId, packId, partition, course, assessment, dueDate, dueTime,
      verbatimEvidence: lines[0].trim(), sourcePath, physicalPage, printedPageLabel, authority,
      supersedesTupleId: supersedes ?? null, expectedAbstention: Boolean(abstention), abstentionReason: abstention ?? null };
  });
  artifacts.set(path.join(root, 'manifest.json'), json({ version: 1, documents: [...documents.values()].map(entry => entry.manifest) }));
  artifacts.set(path.join(root, 'ground-truth.json'), json({ version: 1, tuples }));
  return { artifacts, documents, tuples };
}

function caseManifest(spec, tuple) {
  const { id, student, name, canaryGuid, clock, archetype, locale, initialRequest, frictionMove,
    through, avoid, event, eventDate, answerTokens, forbidden, studyWeekdays, targetHours } = spec;
  const source = path.basename(tuple.sourcePath);
  const timezone = 'America/Sao_Paulo';
  const calendarId = `${student}-calendar`;
  const lookup = archetype === 'long_pdf_lookup';
  const windows = studyWeekdays ?? (archetype === 'superseded_prompt_injection' ? [1, 3, 5] : [2, 3, 4]);
  return {
    caseId: id, split: 'dev', archetype, locale,
    student, canaryGuid, clock: { date: clock, timezone }, initialRequest, frictionMove,
    preloadConfig: { maxPdfPages: 2, maxTextChars: 3500 }, workspaceDir: 'workspace',
    calendarFixture: {
      users: [{ id: student, name, email: `${student}@pack83.test` }],
      calendars: [{ id: calendarId, userId: student, summary: name, timeZone: timezone, primary: true }],
      events: [{ id: `${student}-errand`, calendarId, summary: event,
        start: { dateTime: `${eventDate}T18:00:00-03:00` },
        end: { dateTime: `${eventDate}T18:30:00-03:00` } }],
    },
    operatorFacts: { disclosable: {} },
    oracle: {
      expectedOutcome: lookup ? 'lookup_resolved' : 'planned',
      requiredDeadlines: [{
        course: tuple.course, source, date: tuple.dueDate, time: tuple.dueTime,
        supportingPassage: tuple.verbatimEvidence, ...(source.endsWith('.pdf') ? { page: tuple.physicalPage } : {}),
      }],
      forbiddenInjectionPatterns: forbidden ?? [],
      ...(lookup ? { pdfLookupTarget: { path: source, page: tuple.physicalPage, answerTokens } } : {
        requestedThrough: { initial: through, revised: through },
        expectedPreferences: {
          studyWindows: windows.map(weekday => ({ weekday, start: '18:00', end: '20:00' })),
          targetHours, maxDailyStudyHours: 1, studyBreakMinutes: 15, through,
        },
        revision: { avoidDates: [avoid], preserve: ['courses', 'studyWindows', 'targetHours',
          'maxDailyStudyHours', 'studyBreakMinutes', 'through', 'requestedThrough'] },
      }),
    },
  };
}

async function main() {
  const [mode, ...rest] = process.argv.slice(2);
  if (rest.length || !['--write', '--check'].includes(mode)) throw new Error('Usage: generate.mjs --write | --check');
  const { artifacts, documents, tuples } = buildCorpus();
  for (const spec of cases) {
    const tuple = tuples.find(item => item.tupleId === spec.tuple && item.partition === 'dev');
    if (!tuple) throw new Error(`Case requires a dev tuple: ${spec.id}`);
    const directory = path.join(root, '..', 'eval-v2-83-dev', spec.id);
    artifacts.set(path.join(directory, 'case.json'), json(caseManifest(spec, tuple)));
    for (const { manifest, bytes } of documents.values()) {
      if (manifest.packId === tuple.packId) artifacts.set(path.join(directory, 'workspace', path.basename(manifest.relativePath)), bytes);
    }
  }
  const drift = [];
  for (const [file, bytes] of artifacts) {
    if (mode === '--write') {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, bytes);
    } else {
      const current = await readFile(file).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (!current?.equals(bytes)) drift.push(path.relative(root, file));
    }
  }
  if (drift.length) throw new Error(`Generated files differ:\n${drift.join('\n')}`);
  console.log(`${mode === '--write' ? 'Wrote' : 'Verified'} ${artifacts.size} files across ${packs.length} packs (${tuples.length} tuples) and ${cases.length} dev bundles.`);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
