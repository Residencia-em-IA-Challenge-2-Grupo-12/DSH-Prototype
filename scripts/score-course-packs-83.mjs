import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { runCoursePackBaseline } from '../src/eval-v2/course-packs-83-baseline.mjs';
import { outsideGitPath } from './issue-83-output-path.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

function markdown(report) {
  const lines = ['# Issue #83 course-pack extraction baseline', '',
    '| Partition | Representation | Tuple recall | Exact date/time | Authority | Citation | Omitted | Wrong pairing | False additions | Missing-date false answers | Scan flags | Mean / median ms | Spend USD |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |'];
  const percent = value => value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`;
  const time = value => value?.toFixed(2) ?? 'n/a';
  for (const [partition, representations] of Object.entries(report.strata)) {
    for (const [representation, row] of Object.entries(representations)) {
      lines.push(`| ${partition} | ${representation} | ${percent(row.tupleRecall)} | ${percent(row.exactDateTimeAccuracy)} | ${percent(row.versionAuthorityAccuracy)} | ${percent(row.citationAccuracy)} | ${row.omittedAssessments} | ${row.wrongItemPairing} | ${row.falseAdditions} | ${percent(row.falseAnswerRateOnMissing)} | ${percent(row.scannedPageFlaggedRate)} | ${time(row.latencyMs.mean)} / ${time(row.latencyMs.median)} | ${row.spendUsd} |`);
    }
  }
  return lines.join('\n') + '\n';
}

async function main() {
  const { values } = parseArgs({ options: { json: { type: 'boolean' }, 'out-dir': { type: 'string' } } });
  const directory = values['out-dir'] === undefined ? null : await outsideGitPath(values['out-dir'], root);
  const report = await runCoursePackBaseline();
  const json = JSON.stringify(report, null, 2) + '\n';
  const summary = markdown(report);
  if (directory) {
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'report.json'), json, { flag: 'wx' });
    await writeFile(path.join(directory, 'SUMMARY.md'), summary, { flag: 'wx' });
  }
  process.stdout.write(values.json ? json : summary);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
