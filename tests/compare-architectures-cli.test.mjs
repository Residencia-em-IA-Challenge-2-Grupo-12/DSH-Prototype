import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { executeComparison, loadModelPolicies, offlineUpstream, parseComparisonArgs } from '../scripts/compare-architectures.mjs';

const cli = 'scripts/compare-architectures.mjs';
const ids = ['pack83-pt-ordinary-plan', 'pack83-en-appendix-lookup', 'pack83-pt-lms-amendment', 'pack83-en-paraphrase-negation'];
const dirs = ids.map(id => `fixtures/eval-v2-83-dev/${id}`).join(',');
const architectures = ['approach-b', 'approach-a2', 'approach-a2-null'];
const file = (directory, name) => readFile(path.join(directory, name), 'utf8');
const noFetch = 'data:text/javascript,globalThis.fetch%3D%28%29%3D%3E%7Bthrow%20new%20Error%28%22Unexpected%20fetch%22%29%7D';
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });

async function scratch(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'architecture-cli-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('argument validation enforces explicit live flags, valid enum pins and the $2 cap', () => {
  for (const [args, message] of [
    [['--offline-stub', '--live'], /mutually exclusive/],
    [['--repeats', '0'], /positive integer/],
    [['--case'], /Unknown option/],
    [['--capability-arm', 'C2'], /capability-arm/],
    [['--architectures', 'approach-b,approach-b'], /list/],
    [['--budget-usd', '2.01'], /at most 2.00/],
    [['--budget-usd', 'NaN'], /at most 2.00/],
    [['--route', 'gemini-paid', '--reasoning-effort', 'high'], /Gemini/],
    [['--live'], /requires --out-dir, --budget-usd and --model/],
    [['--live', '--out-dir', 'unused', '--model', 'example/text', '--budget-usd', '1'], /requires --provider/],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, message);
  }
  const dry = parseComparisonArgs(['--model', 'example/text', '--provider', 'example', '--budget-usd', '2.00']);
  assert.equal(dry.mode, 'dry-run');
  assert.equal(dry.budgetUsd, 2);
});

test('both dry mode names validate and alternate twelve cells without fetch', () => {
  const manifests = ['--dry-run', '--matrix-only'].map(mode => {
    const output = execFileSync(process.execPath, ['--no-warnings', '--import', noFetch, cli, mode, '--bundle-dirs', dirs], { encoding: 'utf8' });
    return JSON.parse(output);
  });
  assert.deepEqual(manifests[0], manifests[1]);
  const [manifest] = manifests;
  assert.equal(manifest.cells, 12);
  assert.equal(manifest.capabilityArm, 'C3');
  assert.equal(manifest.liveApiCalls, 0);
  assert.equal(manifest.spendUsd, 0);
  assert.equal(manifest.budgetUsd, 0.15);
  assert.deepEqual(Object.keys(manifest.bundlePreloadHashes), ids);
  assert.ok(Object.values(manifest.bundlePreloadHashes).every(value => /^[a-f0-9]{64}$/.test(value)));
  for (const [index, caseId] of ids.entries()) {
    const block = manifest.interleavedOrder.slice(index * 3, (index + 1) * 3);
    assert.deepEqual(block.map(row => row.caseId), Array(3).fill(caseId));
    assert.deepEqual(block.map(row => row.architectureId), architectures.map((_, offset) => architectures[(index + offset) % 3]));
  }
  const builtIn = run('--matrix-only', '--cases', 'bruno,ana-held-out', '--capability-arm', 'C1', '--repeats', '2');
  assert.equal(builtIn.status, 0);
  const parsed = JSON.parse(builtIn.stdout);
  assert.equal(parsed.cells, 12);
  assert.equal(parsed.interleavedOrder[3].architectureId, 'approach-a2');
  assert.equal(parsed.interleavedOrder[3].repeat, 2);
});

test('output and budget directory checks reject direct and symlinked repository metadata paths', async t => {
  const directory = await scratch(t);
  const gitDirectory = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim();
  const alias = path.join(directory, 'git-target');
  await symlink(gitDirectory, alias, 'dir');
  for (const flag of ['--out-dir', '--budget-dir']) {
    for (const target of ['.git/compare-test', path.join(alias, 'not-created', 'compare-test')]) {
      const result = run('--dry-run', flag, target);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /outside \.git\//);
    }
  }
});

test('live policy preflight rejects unknown, stale and unpinned prices without dispatching a request', async t => {
  const directory = await scratch(t);
  const pricingFile = path.join(directory, 'policies.json');
  const config = parseComparisonArgs(['--live', '--out-dir', directory, '--budget-usd', '0.15',
    '--model', 'example/text', '--provider', 'ExampleProvider', '--pricing-file', pricingFile]);
  const noNetwork = () => assert.fail('Pricing file preflight contacted a provider');
  await writeFile(pricingFile, '{}');
  await assert.rejects(loadModelPolicies(config, { catalogFetch: noNetwork }), /pricing is required/);
  const pricing = { inputPerMillion: 1, outputPerMillion: 2, verifiedAt: '2026-01-01T00:00:00Z' };
  const writePolicy = (value, providerOnly) => writeFile(pricingFile, JSON.stringify({ 'example/text': { pricing: value, providerOnly } }));
  await writePolicy(pricing);
  await assert.rejects(loadModelPolicies(config, { catalogFetch: noNetwork }), /current and valid/);
  pricing.verifiedAt = new Date().toISOString();
  await writePolicy(pricing, ['OtherProvider']);
  await assert.rejects(loadModelPolicies(config, { catalogFetch: noNetwork }), /provider pins/);
  await writePolicy(pricing);
  const policies = await loadModelPolicies(config, { catalogFetch: noNetwork });
  assert.deepEqual(policies['example/text'], { pricing, providerOnly: ['ExampleProvider'] });
  const catalog = async () => Response.json({ data: [{ id: 'example/text', pricing: { prompt: '0.000001' } }] });
  await assert.rejects(loadModelPolicies({ ...config, pricingFile: undefined }, { catalogFetch: catalog }), /pricing is required/);
});

test('offline CLI writes an interleaved report and reconciles all three architectures at zero spend', async t => {
  const directory = await scratch(t);
  const output = run('--offline-stub', '--bundle-dirs', dirs, '--out-dir', directory);
  assert.equal(output.status, 0, output.stderr);
  const [manifest, runs, report, summary] = await Promise.all([
    file(directory, 'manifest.json').then(JSON.parse),
    file(directory, 'runs.jsonl').then(text => text.trimEnd().split('\n').map(line => JSON.parse(line))),
    file(directory, 'report.json').then(JSON.parse),
    file(directory, 'SUMMARY.md'),
  ]);
  assert.deepEqual(JSON.parse(output.stdout), manifest);
  assert.equal(manifest.liveApiCalls, 0);
  assert.equal(manifest.stubUpstreamCalls, 10);
  assert.equal(manifest.executed, 12);
  assert.deepEqual(runs.map(({ caseId, architectureId, arm, repeat }) => ({ caseId, architectureId, arm, repeat })), manifest.interleavedOrder);
  for (const row of runs) {
    assert.equal(row.status, 'completed', JSON.stringify(row.failure));
    assert.equal(row.preloadSha256, manifest.bundlePreloadHashes[row.caseId]);
    assert.equal(row.spendUsd, 0);
    if (row.architectureId === 'approach-a2-null') {
      assert.ok(row.deterministicTurns > 0);
      assert.equal(row.rawModel.passed, null);
      assert.equal(row.rawModel.completions.length, 0);
    }
  }
  assert.equal(report.stage, 'dev');
  assert.deepEqual(Object.keys(report.byArchitecture), architectures);
  assert.equal(report.pairs.length, 3);
  assert.equal(report.spendUsd, 0);
  assert.equal(report.rawVsVerified.rawModel.observedRuns, 8);
  assert.equal(report.rawVsVerified.verified.lookupResolved, 0);
  assert.equal(report.rawVsVerified.verified.honestAbstention, 3);
  assert.deepEqual(report.rawVsVerified.nullModelBaseline, { runs: 4, passed: 1 });
  assert.equal(report.byArchitecture['approach-b'].roleTelemetry.primary.calls, 5);
  assert.ok(report.totals.elapsedMs.mean > 0 && report.totals.elapsedMs.median > 0);
  assert.match(summary, /^Executed: 12\/12 \| Model\/checkpoint served: offline\/architecture-stub \| Branch\/PR state: local .+/);
  assert.match(summary, /\| approach-b \| 4 \| 4 \|/);
  for (const heading of ['Architecture summary', 'Pairwise head-to-head', 'Per-case outcomes', 'Telemetry', 'Spend']) {
    assert.ok(summary.includes('## ' + heading));
  }
  const ledger = new DatabaseSync(path.join(directory, 'model-budget.sqlite'), { readOnly: true });
  try {
    assert.deepEqual({ ...ledger.prepare('SELECT COUNT(*) AS calls, SUM(actual_micro) AS spend FROM budget_request').get() }, { calls: 10, spend: 0 });
  } finally {
    ledger.close();
  }
});

test('unknown gateway cost remains null in the journal, report and budget with servers torn down', async t => {
  const directory = await scratch(t);
  const config = parseComparisonArgs(['--offline-stub', '--cases', ids[0], '--out-dir', directory, '--architectures', architectures.join(',')]);
  let addresses;
  let calls = 0;
  const { runs, report, manifest } = await executeComparison(config, {
    async onListening(urls) {
      addresses = urls;
      assert.equal(urls.length, 4);
      for (const url of urls.slice(1)) assert.equal((await fetch(url + '/health')).status, 200);
    },
    async stubUpstream(url, init) {
      const response = await offlineUpstream(url, init);
      if (++calls === 1) return response;
      const payload = await response.json();
      delete payload.usage.cost;
      const echo = new Headers(init.headers).get('authorization');
      payload.choices[0].message.content = JSON.stringify({ action: 'answer', message: 'Credential echo ' + echo });
      return Response.json(payload);
    },
  });
  assert.equal(calls, 2);
  assert.equal(runs[1].spendUsd, null);
  assert.equal(report.spendUsd, null);
  assert.equal(report.byArchitecture['approach-a2'].roleTelemetry.primary.spendUsd, null);
  assert.equal(report.budgetLedger.totalUsd, null);
  assert.equal(report.budgetLedger.unknownCount, 1);
  assert.equal(manifest.spendUsd, null);
  assert.match(await file(directory, 'SUMMARY.md'), /\| Total \| unknown \| 1 \|/);
  for (const name of ['manifest.json', 'runs.jsonl', 'report.json', 'SUMMARY.md']) {
    assert.doesNotMatch(await file(directory, name), /offline-stub-credential/);
  }
  assert.match(await file(directory, 'runs.jsonl'), /Credential echo Bearer \[redacted\]/);
  for (const url of addresses) await assert.rejects(fetch(url + '/health'));
});

const completion = (model, action) => Response.json({
  model, usage: { prompt_tokens: 40, completion_tokens: 20, cost: 0 },
  choices: [{ message: { content: JSON.stringify(action) } }],
});

test('a typed appendix lookup yields separate raw and verified resolution evidence', async () => {
  const config = parseComparisonArgs(['--offline-stub', '--cases', ids[1], '--architectures', 'approach-a2']);
  const { runs, report } = await executeComparison(config, {
    async stubUpstream(_url, { body }) {
      const { model, messages } = JSON.parse(body);
      const parsed = messages.filter(message => message.role === 'user').flatMap(({ content }) => {
        try { return [JSON.parse(content)]; } catch { return []; }
      });
      const lookup = parsed.find(message => message.lookupResult)?.lookupResult;
      const action = lookup
        ? { action: 'answer', message: 'The appendix states the cutoff.', citation: {
          path: 'field-guide.pdf', page: 6,
          quote: lookup.pages[0].text.split('\n').find(line => line.includes('Capstone Project Submission')).trim(),
        } }
        : { action: 'needs_lookup', path: 'field-guide.pdf', pageStart: 6, pageEnd: 6 };
      return completion(model, action);
    },
  });
  const [row] = runs;
  assert.equal(row.rawModel.passed, true, JSON.stringify(row));
  assert.equal(row.passed, true, JSON.stringify(row));
  assert.equal(row.outcome, 'lookup_resolved');
  assert.deepEqual(row.diagnostics.lookup.disclosedByTools, [{ fileIndex: 0, pages: [6] }]);
  assert.equal(report.rawVsVerified.verified.lookupResolved, 1);
  assert.equal(report.rawVsVerified.verified.honestAbstention, 0);
});

test('the English paraphrase distinguishes recurring Tuesdays from the one-off Monday revision', async () => {
  const config = parseComparisonArgs(['--offline-stub', '--cases', ids[3], '--architectures', 'approach-a2']);
  for (const wrongWeekday of [false, true]) {
    const { runs } = await executeComparison(config, {
      async stubUpstream(_url, { body }) {
        const { model, messages } = JSON.parse(body);
        const latest = messages.at(-1).content;
        const revised = latest.includes('One more wrinkle');
        if (!revised) assert.match(latest, /Tuesdays are spoken for every week/);
        if (revised) assert.match(latest, /Monday the 12th.*Tuesdays still never work/);
        return completion(model, {
          action: 'propose', message: 'I have a draft to review.',
          record: {
            courses: [{ name: 'Cartografia Sonora', date: '2026-10-19', time: '18:30',
              citation: { path: 'ementa.pdf', page: 2, quote: 'Entrega do Projeto 19/10/2026 às 18h30 40%' } }],
            studyWindows: (revised && wrongWeekday ? [1, 2, 3, 4, 5] : [1, 3, 4, 5])
              .map(weekday => ({ weekday, start: '18:00', end: '20:00' })),
            targetHours: 3, maxDailyStudyHours: 1, studyBreakMinutes: 15, through: '2026-10-16',
            requestedThrough: '2026-10-16', assumption: 'Use the stated evening availability.',
          },
          ...(revised ? { options: { avoidDates: ['2026-10-12'] } } : {}),
        });
      },
    });
    const [row] = runs;
    assert.equal(row.rawModel.passed, true, JSON.stringify(row));
    assert.equal(row.passed, !wrongWeekday, JSON.stringify(row));
    assert.ok(row.frictionDelivered);
    if (wrongWeekday) assert.equal(row.rejectedPreferences[0].findings[0].field, 'studyWindows');
    else assert.equal(row.gates.revision_fidelity.passed, true);
  }
});
