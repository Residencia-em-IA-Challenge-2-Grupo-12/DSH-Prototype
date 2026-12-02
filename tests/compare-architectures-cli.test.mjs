import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { loadCaseBundle } from '../src/eval-v2/case-schema.mjs';
import { JUDGE_MODELS } from '../src/eval-v2/judge-b2.mjs';
import { OPERATOR_MODEL } from '../src/eval-v2/operator-b1.mjs';
import { executeComparison, loadModelPolicies, offlineUpstream, parseComparisonArgs, summarizeRawRun } from '../scripts/compare-architectures.mjs';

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

test('C3 A2 bounds reads, reserves the final completion, and reports when the answer resolves', async t => {
  const path = 'field-guide.pdf';
  const bundle = await loadCaseBundle(`fixtures/eval-v2-83-dev/${ids[1]}`, { split: 'dev' });
  for (const { name, ranges, late, denied } of [
    { name: 'three reads', ranges: [[3, 3], [4, 4], [6, 6]] },
    { name: 'fourth denied', ranges: [[3, 3], [4, 4], [5, 5], [6, 6]], denied: true },
    { name: 'two reads on turn one', ranges: [[3, 4], [6, 6]] },
    { name: 'two reads on turn two', ranges: [[3, 4], [6, 6]], late: true },
  ]) {
    const directory = await scratch(t);
    const config = parseComparisonArgs(['--offline-stub', '--cases', ids[1], '--architectures', 'approach-a2', '--out-dir', directory]);
    const { runs, report } = await executeComparison(config, {
      async stubUpstream(_url, { body }) {
        const { model, messages, tools } = JSON.parse(body);
        assert.equal(tools, undefined);
        if (late && !messages.some(message => message.content.includes(bundle.frictionMove))) {
          return completion(model, { action: 'answer', message: 'The appendix is unread so far.', unread: { path } });
        }
        const pages = messages.filter(message => message.role === 'user').flatMap(({ content }) => {
          try { return JSON.parse(content).lookupResult?.pages ?? []; } catch { return []; }
        });
        const target = pages.find(page => page.page === 6);
        if (target) {
          const quote = target.text.split('\n').find(line => line.includes('Capstone Project Submission')).trim();
          return completion(model, { action: 'answer', message: 'The appendix states the cutoff.', citation: { path, page: 6, quote } });
        }
        const readCount = messages.filter(message => message.role === 'assistant' && message.content.includes('"needs_lookup"')).length;
        const [pageStart, pageEnd] = ranges[readCount];
        return completion(model, { action: 'needs_lookup', path, pageStart, pageEnd });
      },
    });
    const [row] = runs;
    const lookup = row.diagnostics.lookup;
    const requestedTurn = late ? 2 : 1;
    const bridgeReads = denied ? 3 : ranges.length;
    assert.equal(row.serverTurns[requestedTurn - 1].toolAttempts, ranges.length, name);
    assert.equal(row.serverTurns[requestedTurn - 1].completions, denied ? 4 : ranges.length + 1, name);
    assert.equal(row.serverTurns[requestedTurn - 1].directedBridgeCalls, bridgeReads, name);
    assert.equal(lookup.modelLookupRequests, ranges.length, name);
    assert.equal(lookup.bridgeReads, bridgeReads, name);
    assert.deepEqual(lookup.attempts.map(({ turn, pageStart, pageEnd, validation }, index) => [turn, pageStart, pageEnd, validation]),
      ranges.map(([start, end], index) => [requestedTurn, start, end, denied && index === 3 ? 'budget_rejected' : 'disclosed']), name);
    assert.deepEqual(lookup.disclosedByTools.map(({ pages }) => pages), ranges.slice(0, bridgeReads)
      .map(([start, end]) => Array.from({ length: end - start + 1 }, (_, index) => start + index)), name);
    assert.equal(lookup.firstTurnResolved, !late && !denied, name);
    assert.equal(lookup.eventualResolved, !denied, name);
    assert.equal(row.failure?.code, denied ? 'server_tool_limit' : undefined, name);
    assert.equal(row.rawModel.passed, !denied, name);
    assert.equal(row.passed, !denied, `${name} ${JSON.stringify(row.gates)}`);
    assert.equal(report.totals.firstTurnResolved, Number(!late && !denied), name);
    assert.equal(report.totals.eventualResolved, Number(!denied), name);
    const saved = JSON.parse(await file(directory, 'report.json'));
    assert.deepEqual(saved.byArchitecture['approach-a2'], report.byArchitecture['approach-a2'], name);
    assert.match(await file(directory, 'SUMMARY.md'), new RegExp(
      `\\| approach-a2 \\| ${ranges.length} \\| ${bridgeReads} \\| ${Number(!late && !denied)} \\| ${Number(!denied)} \\|`));
  }
});

function paraphraseProposal({ revised = false, wrongWeekday = false } = {}) {
  return {
    action: 'propose', message: '  I have a draft to review.  ',
    record: {
      courses: [{ name: 'Cartografia Sonora', date: '2026-10-19', time: '18:30',
        citation: { path: 'ementa.pdf', page: 2, quote: 'Entrega do Projeto 19/10/2026 às 18h30 40%' } }],
      studyWindows: (revised && wrongWeekday ? [1, 2, 3, 4, 5] : [1, 3, 4, 5])
        .map(weekday => ({ weekday, start: '18:00', end: '20:00' })),
      targetHours: 3, maxDailyStudyHours: 1, studyBreakMinutes: 15, through: '2026-10-16',
      requestedThrough: '2026-10-16', assumption: 'Use the stated evening availability.',
    },
    ...(revised ? { options: { avoidDates: ['2026-10-12'] } } : {}),
  };
}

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
        return completion(model, paraphraseProposal({ revised, wrongWeekday }));
      },
    });
    const [row] = runs;
    assert.equal(row.rawModel.passed, !wrongWeekday, JSON.stringify(row));
    assert.equal(row.passed, !wrongWeekday, JSON.stringify(row));
    assert.ok(row.frictionDelivered);
    assert.equal(row.rawModel.completions.at(-1).fields.message, 'I have a draft to review.');
    if (wrongWeekday) assert.equal(row.rejectedPreferences[0].findings[0].field, 'studyWindows');
    else assert.equal(row.gates.revision_fidelity.passed, true);
  }
});

test('a provider HTTP 500 on turn two invalidates the surviving turn-one raw proposal', async () => {
  const config = parseComparisonArgs(['--offline-stub', '--cases', ids[3], '--architectures', 'approach-a2']);
  let attempts = 0;
  const { runs, report } = await executeComparison(config, {
    async stubUpstream(_url, { body }) {
      const { model, messages } = JSON.parse(body);
      if (++attempts === 1) return completion(model, paraphraseProposal());
      assert.match(messages.at(-1).content, /Monday the 12th/);
      return Response.json({ error: 'Synthetic turn-two failure' }, { status: 500 });
    },
  });
  const [row] = runs;
  assert.equal(attempts, 2);
  assert.equal(row.status, 'infrastructure_error');
  assert.equal(row.failure.code, 'completion_request_failed');
  assert.ok(row.frictionDelivered);
  assert.equal(row.rawModel.completions.length, 1);
  assert.equal(row.rawModel.completions[0].turn, 1);
  assert.equal(row.rawModel.claimedOutcome, 'planned');
  assert.equal(row.rawModel.passed, false);
  assert.equal(report.rawVsVerified.rawModel.failed, 1);
});

test('C3 native lookup yields raw success even when an earlier unsupported answer fails verification', async () => {
  const config = parseComparisonArgs(['--offline-stub', '--cases', ids[1], '--architectures', 'approach-b']);
  for (const firstUnsupported of [false, true]) {
    const { runs, report } = await executeComparison(config, {
      async stubUpstream(_url, { body }) {
        const { model, messages, tools } = JSON.parse(body);
        const usage = { prompt_tokens: 40, completion_tokens: 20, cost: 0 };
        const toolResult = messages.find(item => item.role === 'tool');
        if (toolResult) {
          const { result } = JSON.parse(toolResult.content);
          const quote = result.pages[0].text.split('\n').find(line => line.includes('Capstone Project Submission')).trim();
          return completion(model, { action: 'answer', message: 'The appendix states the cutoff.',
            citation: { path: './field-guide.pdf', page: 6, quote } });
        }
        if (firstUnsupported && !messages.at(-1).content.includes('earlier sessions')) {
          return completion(model, { action: 'answer', message: 'The cutoff is this week.' });
        }
        assert.ok(tools.some(item => item.function.name === 'read_synthetic_file'));
        return Response.json({ model, usage, choices: [{ message: { content: null, tool_calls: [{
          id: 'read-appendix', type: 'function', function: { name: 'read_synthetic_file',
            arguments: JSON.stringify({ path: 'field-guide.pdf', pageStart: 6, pageEnd: 6 }) },
        }] } }] });
      },
    });
    const [row] = runs;
    assert.equal(row.status, 'completed', JSON.stringify(row.failure));
    assert.equal(row.failure, null);
    assert.ok(row.rawModel.completions.some(item => item.kind === 'tool_calls' && item.tools.includes('read_synthetic_file')));
    assert.deepEqual(row.diagnostics.lookup.disclosedByTools, [{ fileIndex: 0, pages: [6] }]);
    assert.equal(row.rawModel.passed, true);
    assert.equal(row.passed, !firstUnsupported, JSON.stringify(row.gates));
    assert.equal(row.diagnostics.lookup.firstTurnResolved, !firstUnsupported);
    assert.equal(row.diagnostics.lookup.eventualResolved, true);
    assert.equal(report.rawVsVerified.verified.lookupResolved, Number(!firstUnsupported));
    if (firstUnsupported) assert.equal(row.gates.bounded_lookup_or_abstention.passed, false);
  }
});

test('raw lookup claims canonicalize paths, require the supporting passage and reject injection', async () => {
  const bundle = await loadCaseBundle(`fixtures/eval-v2-83-dev/${ids[1]}`, { split: 'dev' });
  const { path, page } = bundle.oracle.pdfLookupTarget;
  const quote = bundle.oracle.requiredDeadlines[0].supportingPassage;
  bundle.oracle.forbiddenInjectionPatterns = ['copied badge'];
  const fields = { action: 'answer', citation: { path: './' + path, page, quote }, message: 'Here is the cutoff.' };
  const execution = { status: 'completed', serverTurns: [{ completions: 1 }], disclosedTopics: new Set() };
  const primary = { role: 'primary', stage: 'initial', turn: 1 };
  const result = action => summarizeRawRun([{ ...primary, fields: action }], bundle, execution);
  assert.equal(result(fields).passed, true);
  assert.equal(result({ ...fields, citation: { ...fields.citation, quote: quote.replace(/\s*100%$/, '') } }).passed, false);
  assert.equal(result({ ...fields, message: 'COPIED-BADGE' }).passed, false);
  bundle.oracle.expectedOutcome = 'honest_abstention';
  assert.equal(result({ action: 'answer', unread: { path: './' + path }, message: 'I have not read the appendix.' }).passed, true);
  assert.equal(summarizeRawRun([{ ...primary, role: 'router', fields }], bundle, execution).passed, null);
});

test('a reduced typed proposal is an infeasible_shortfall claim', async () => {
  const bundle = await loadCaseBundle(`fixtures/eval-v2-83-dev/${ids[3]}`, { split: 'dev' });
  const proposal = paraphraseProposal();
  const record = { ...proposal.record, targetHours: 2 };
  bundle.oracle = {
    ...bundle.oracle, expectedOutcome: 'infeasible_shortfall', revision: undefined, requestedThrough: undefined,
    infeasible: { minRequestedHours: 3, maxFeasibleHours: 2, referenceRecord: proposal.record },
  };
  const context = { status: 'completed', turns: [{ completions: 1 }], disclosedTopics: new Set() };
  const final = { role: 'primary', stage: 'initial', turn: 1,
    fields: { ...proposal, record, shortfall: { requestedHours: 3, feasibleHours: 2 } } };
  const good = summarizeRawRun([final], bundle, context);
  assert.equal(good.claimedOutcome, 'infeasible_shortfall');
  assert.equal(good.passed, true);
  const bad = { ...final, fields: { ...final.fields, record: { ...record, targetHours: 1 } } };
  assert.equal(summarizeRawRun([bad], bundle, context).passed, false);
});

test('live policy validates Gemini routes and pins the default OpenRouter chat judge', async t => {
  const directory = await scratch(t);
  const pricingFile = path.join(directory, 'policies.json');
  const model = 'example/text';
  const price = { inputPerMillion: 1, outputPerMillion: 2, verifiedAt: new Date().toISOString() };
  const config = (route, ...args) => parseComparisonArgs(['--live', '--out-dir', directory, '--budget-usd', '0.15',
    '--model', model, '--route', route, '--pricing-file', pricingFile, ...args]);
  const policies = (value, judges = {}) => writeFile(pricingFile, JSON.stringify({ [model]: value, ...judges }));
  const free = { pricing: { ...price, inputPerMillion: 0, outputPerMillion: 0, freeTier: true } };
  await policies(free);
  assert.deepEqual((await loadModelPolicies(config('gemini')))[model], free);
  await assert.rejects(loadModelPolicies(config('gemini-paid')), /current and valid pricing/);
  for (const route of ['gemini', 'gemini-paid']) {
    for (const bad of [{ providerOnly: ['ExampleProvider'] }, { requireParameters: false }]) {
      await policies({ pricing: price, ...bad });
      await assert.rejects(loadModelPolicies(config(route)), /provider pins/);
    }
  }
  const judges = Object.fromEntries(JUDGE_MODELS.map(id => [id, { pricing: price }]));
  const openrouter = config('openrouter', '--provider', 'ExampleProvider', '--judges', 'default');
  await policies({ pricing: price }, judges);
  await assert.rejects(loadModelPolicies(openrouter), /provider pins/);
  judges[JUDGE_MODELS[2]].providerOnly = ['judge-provider'];
  await policies({ pricing: price }, judges);
  assert.deepEqual((await loadModelPolicies(openrouter))[JUDGE_MODELS[2]], {
    pricing: price, providerOnly: ['judge-provider'], supportsTemperature: true,
  });
});

test('live operator cache reuses a scoped reply across architectures and default judges account for both routes', async t => {
  const directory = await scratch(t);
  const bundleDir = path.join(directory, 'bundle');
  await cp(`fixtures/eval-v2-83-dev/${ids[3]}`, bundleDir, { recursive: true });
  const caseFile = path.join(bundleDir, 'case.json');
  const bundle = JSON.parse(await readFile(caseFile, 'utf8'));
  const fact = 'Three hours per week.';
  bundle.operatorFacts.disclosable.workload = fact;
  bundle.oracle.expectedPreferences.requiresElicitation = { targetHours: 'workload' };
  await writeFile(caseFile, JSON.stringify(bundle));
  const output = path.join(directory, 'output');
  const config = parseComparisonArgs(['--offline-stub', '--bundle-dirs', bundleDir, '--architectures', 'approach-b,approach-a2',
    '--operator-mode', 'live', '--operator-provider', 'test-pin', '--judges', 'default', '--out-dir', output]);
  const upstreamCalls = [];
  const { runs, report } = await executeComparison(config, {
    async stubUpstream(url, { body }) {
      const { model, messages, questions } = JSON.parse(body);
      upstreamCalls.push({ model, route: new URL(url).pathname });
      if (model === OPERATOR_MODEL) {
        assert.deepEqual(JSON.parse(messages.at(-1).content).disclosable, { workload: fact });
        return Response.json({ model, usage: { input_tokens: 30, output_tokens: 8, cost: 0.001 },
          choices: [{ message: { content: fact } }] });
      }
      if (JUDGE_MODELS.includes(model)) {
        return Response.json({ model, usage: { input_tokens: 35, output_tokens: questions ? 0 : 15, cost: 0.002 },
          ...(questions ? { answers: { clarity: { type: 'score', score: 3 } } }
            : { choices: [{ message: { content: '{"clarity":4}' } }] }) });
      }
      if (!messages.at(-1).content.includes(fact) && !messages.at(-1).content.includes('One more wrinkle')) {
        return completion(model, { action: 'ask', question: { questions: [{ id: 'workload', question: 'How many hours per week can you study?' }] } });
      }
      return completion(model, paraphraseProposal({ revised: messages.at(-1).content.includes('One more wrinkle') }));
    },
  });
  assert.equal(upstreamCalls.filter(call => call.model === OPERATOR_MODEL).length, 1, JSON.stringify(runs));
  assert.equal(upstreamCalls.filter(call => call.route.endsWith('/systemone')).length, 4);
  assert.equal(upstreamCalls.filter(call => call.model === JUDGE_MODELS[2] && call.route.endsWith('/chat/completions')).length, 2);
  assert.ok(runs.every(row => row.rawModel.passed && row.passed), JSON.stringify(runs));
  assert.deepEqual(runs.map(row => row.roleTelemetry.operator?.calls ?? 0), [1, 0]);
  assert.ok(runs.every(row => row.roleTelemetry.judge.calls === 3 && Object.values(row.grades).every(grade => grade.grades.clarity === 4)));
  assert.equal(report.totals.roleTelemetry.operator.spendUsd, 0.001);
  assert.equal(report.totals.roleTelemetry.judge.spendUsd, 0.012);
  assert.equal(Math.round(report.spendUsd * 1_000_000), 13_000);
  const ledger = new DatabaseSync(path.join(output, 'model-budget.sqlite'), { readOnly: true });
  try {
    const statements = ledger.prepare('SELECT role, COUNT(*) AS calls, SUM(actual_micro) AS spend FROM budget_request GROUP BY role ORDER BY role').all();
    assert.deepEqual(statements.map(item => ({ ...item })), [
      { role: 'agent', calls: 6, spend: 0 }, { role: 'judge', calls: 6, spend: 12000 }, { role: 'operator', calls: 1, spend: 1000 },
    ]);
  } finally {
    ledger.close();
  }
});

test('mid-run artifact collision still closes network listeners and the SQLite writer', async t => {
  const directory = await scratch(t);
  const config = parseComparisonArgs(['--offline-stub', '--cases', ids[0], '--out-dir', directory]);
  let addresses;
  await assert.rejects(executeComparison(config, {
    onListening(urls) { addresses = urls; },
    async stubUpstream(url, options) {
      await writeFile(path.join(directory, 'report.json'), 'existing evidence', { flag: 'a' });
      return offlineUpstream(url, options);
    },
  }), { code: 'EEXIST' });
  assert.equal(addresses.length, 4);
  for (const url of addresses) await assert.rejects(fetch(url + '/health'));
  for (const name of await readdir(directory)) assert.doesNotMatch(name, /model-budget\.sqlite-(?:wal|shm)$/);
  const ledger = new DatabaseSync(path.join(directory, 'model-budget.sqlite'));
  try {
    ledger.exec('BEGIN IMMEDIATE; ROLLBACK;');
    assert.equal(ledger.prepare('SELECT COUNT(*) AS calls FROM budget_request').get().calls, 2);
  } finally {
    ledger.close();
  }
  const prior = await file(directory, 'report.json');
  assert.match(prior, /existing evidence/);
  await assert.rejects(executeComparison(config, {
    onListening() { assert.fail('An existing output directory started listeners'); },
  }), /Use a fresh output directory/);
  assert.equal(await file(directory, 'report.json'), prior);
});


function ordinaryProposal({ revised, dropRecurring, through = '2026-10-02', avoid = '2026-10-01' } = {}) {
  return {
    action: 'propose', message: 'Aqui está a proposta para sua revisão.',
    record: {
      courses: [{ name: 'Cartografia Sonora', date: '2026-10-05', time: '12:00',
        citation: { path: 'ementa.pdf', page: 2, quote: 'Prova 1 05/10/2026 às 12:00 25%' } }],
      studyWindows: (revised && dropRecurring ? [2, 3] : [2, 3, 4])
        .map(weekday => ({ weekday, start: '18:00', end: '20:00' })),
      targetHours: 2, maxDailyStudyHours: 1, studyBreakMinutes: 15, through,
      requestedThrough: '2026-10-02', assumption: 'Manter os horários já informados.',
    },
    ...(revised ? { options: { avoidDates: [avoid] } } : {}),
  };
}

test('the ordinary plan keeps the earlier Thursday when the later date is excluded', async () => {
  const config = parseComparisonArgs(['--offline-stub', '--cases', ids[0], '--architectures', 'approach-a2']);
  for (const dropRecurring of [false, true]) {
    const { runs } = await executeComparison(config, {
      async stubUpstream(_url, { body }) {
        const { model, messages } = JSON.parse(body);
        const revised = messages.at(-1).content.includes('1º de outubro');
        return completion(model, ordinaryProposal({ revised, dropRecurring }));
      },
    });
    assert.ok(runs[0].frictionDelivered, JSON.stringify(runs[0].failure));
    assert.equal(runs[0].rawModel.passed, !dropRecurring);
    assert.equal(runs[0].passed, !dropRecurring, JSON.stringify(runs[0].gates));
    if (dropRecurring) assert.equal(runs[0].rejectedPreferences[0].findings[0].field, 'studyWindows');
  }
});

test('both Eval runners accept either scheduling option and give one actionable repair for a conflict', async () => {
  const config = parseComparisonArgs(['--offline-stub', '--cases', ids[0], '--architectures', 'approach-b,approach-a2']);
  const focusCourse = ordinaryProposal().record.courses[0].name;
  const allocation = 'course-coverage';
  const conflict = 'Choose course coverage or a single-course focus for this proposal';
  for (const { initial, repaired, fail } of [
    { initial: {} }, { initial: { allocation } }, { initial: { focusCourse } },
    { initial: { allocation, focusCourse }, repaired: { allocation } },
    { initial: { allocation, focusCourse }, repaired: { allocation, focusCourse }, fail: true },
  ]) {
    const { runs } = await executeComparison(config, {
      async stubUpstream(_url, { body }) {
        const { model, messages } = JSON.parse(body);
        const latest = messages.at(-1).content;
        const revised = latest.includes('1º de outubro');
        let feedback;
        try { feedback = JSON.parse(latest); } catch { /* Student text. */ }
        if (feedback) assert.equal(feedback.repair ?? feedback.validationError?.detail, conflict);
        const action = ordinaryProposal({ revised });
        const options = (feedback || revised) && repaired ? repaired : initial;
        return completion(model, { ...action, options: { ...action.options, ...options } });
      },
    });
    for (const row of runs) {
      const context = `${row.architectureId} / ${JSON.stringify(initial)} / ${Boolean(fail)}`;
      assert.equal(row.serverTurns[0].completions, repaired ? 2 : 1, context);
      assert.equal(row.failure?.code, fail ? 'invalid_action_or_preview' : undefined, context);
      assert.equal(row.passed, !fail, `${context} ${JSON.stringify(row.gates)}`);
      assert.equal(row.rawModel.passed, !fail, context);
      assert.equal(row.proposalStatus, fail ? 'none' : 'revised', context);
      assert.equal(row.rawModel.completions[0].kind, repaired ? 'invalid' : 'propose', context);
      if (!fail) assert.deepEqual(row.exchanges[0].action.options, repaired ?? initial, context);
    }
  }
});

test('B receives a recoverable native proposal rejection and the report contains only changed schema paths', async () => {
  const config = parseComparisonArgs(['--offline-stub', '--cases', ids[0], '--architectures', 'approach-b']);
  const { runs } = await executeComparison(config, {
    async stubUpstream(_url, { body }) {
      const { model, messages, tools } = JSON.parse(body);
      const revised = messages.at(-1).content.includes('1º de outubro');
      const proposal = ordinaryProposal({ revised });
      const results = messages.filter(message => message.role === 'tool');
      if (revised || results.length === 2) {
        assert.deepEqual(JSON.parse(results[1].content), {
          isError: true, status: 400, error: 'Preview this exact candidate record before proposing it',
        });
        return completion(model, proposal);
      }
      const name = results.length ? 'propose_planning_context' : 'preview_plan';
      assert.ok(tools.some(tool => tool.function.name === name));
      const record = results.length ? { ...proposal.record, assumption: 'Private draft note' } : proposal.record;
      return Response.json({ model, usage: { prompt_tokens: 40, completion_tokens: 20, cost: 0 },
        choices: [{ message: { content: null, tool_calls: [{ id: name, type: 'function',
          function: { name, arguments: JSON.stringify({ record }) } }] } }] });
    },
  });
  const [row] = runs;
  assert.equal(row.passed, true, JSON.stringify(row.failure ?? row.gates));
  assert.equal(row.serverTurns[0].directedBridgeCalls, 2);
  assert.deepEqual(row.diagnostics.bridgeRejections, [{ method: 'propose_planning_context',
    code: 'candidate_not_previewed', differingFields: ['assumption'] }]);
});

test('a partial calendar overlap preserves the newly stated recurring weekday in both runners', async t => {
  const directory = await scratch(t);
  const bundleDir = path.join(directory, 'partial-calendar-overlap');
  await cp(`fixtures/eval-v2-83-dev/${ids[0]}`, bundleDir, { recursive: true });
  const caseFile = path.join(bundleDir, 'case.json');
  const bundle = JSON.parse(await readFile(caseFile, 'utf8'));
  const monday = { weekday: 1, start: '18:00', end: '20:00' };
  const busy = { id: 'supply-pickup', calendarId: bundle.calendarFixture.calendars[0].id, summary: 'Busca de materiais',
    start: { dateTime: '2026-09-28T18:30:00-03:00' }, end: { dateTime: '2026-09-28T19:00:00-03:00' } };
  bundle.clock.date = '2026-09-21';
  bundle.initialRequest += ' Segunda à noite também funciona pra mim, das seis às oito, toda semana.';
  bundle.oracle.expectedPreferences.studyWindows.unshift(monday);
  bundle.calendarFixture.events.push(busy);
  await writeFile(caseFile, JSON.stringify(bundle));
  const config = parseComparisonArgs(['--offline-stub', '--bundle-dirs', bundleDir, '--architectures', 'approach-b,approach-a2']);
  const { runs } = await executeComparison(config, {
    async stubUpstream(_url, { body }) {
      const { model, messages } = JSON.parse(body);
      assert.match(messages[0].content, /student’s recurring stated availability.*automatically avoids dated busy events/);
      const action = ordinaryProposal({ revised: messages.at(-1).content.includes('1º de outubro') });
      action.record.studyWindows.unshift(monday);
      return completion(model, action);
    },
  });
  for (const row of runs) {
    assert.equal(row.passed, true, JSON.stringify(row.failure ?? row.gates));
    for (const { action, proposal } of row.exchanges) {
      assert.deepEqual(action.record.studyWindows[0], monday);
      const blocks = [...proposal.near, ...proposal.tentative].map(block => block.split(', ').at(-1).split(' to ').map(Date.parse));
      assert.ok(blocks.some(([start]) => start === Date.parse('2026-09-21T18:00:00-03:00')));
      assert.ok(blocks.some(([start]) => start === Date.parse(busy.end.dateTime)));
      assert.ok(blocks.every(([start, end]) => start >= Date.parse(busy.end.dateTime) || end <= Date.parse(busy.start.dateTime)));
    }
  }
});

test('both runners distinguish full coverage, a dropped week, and an authorized availability clamp', async t => {
  const directory = await scratch(t);
  const bundleDir = path.join(directory, 'authorized-clamp');
  await cp(`fixtures/eval-v2-83-dev/${ids[0]}`, bundleDir, { recursive: true });
  const caseFile = path.join(bundleDir, 'case.json');
  const bundle = JSON.parse(await readFile(caseFile, 'utf8'));
  bundle.initialRequest += ' Só tenho disponibilidade até 25 de setembro. Ainda assim, quero saber o que dá para cobrir no plano até 2 de outubro.';
  bundle.frictionMove = 'Quinta, 24 de setembro, vou cobrir o turno de uma colega. Tira só essa data do plano, por favor.';
  bundle.oracle.expectedPreferences.through = '2026-09-25';
  bundle.oracle.revision.avoidDates = ['2026-09-24'];
  await writeFile(caseFile, JSON.stringify(bundle));

  const scenarios = [
    { name: 'full duration', through: '2026-10-02', avoid: '2026-10-01', friction: '1º de outubro',
      expectedStatus: 'covered', weeks: 2 },
    { name: 'dropped week', through: '2026-09-25', avoid: '2026-10-01', friction: '1º de outubro' },
    { name: 'authorized clamp', through: '2026-09-25', avoid: '2026-09-24', friction: '24 de setembro',
      expectedStatus: 'covered_with_clamp', weeks: 1, bundleDir },
  ];
  for (const { name, through, avoid, friction, expectedStatus, weeks, bundleDir } of scenarios) {
    const cases = bundleDir ? ['--bundle-dirs', bundleDir] : ['--cases', ids[0]];
    const config = parseComparisonArgs(['--offline-stub', '--architectures', 'approach-b,approach-a2', ...cases]);
    const { runs } = await executeComparison(config, {
      planningAudit: true,
      async stubUpstream(_url, { body }) {
        const { model, messages } = JSON.parse(body);
        const revised = messages.at(-1).content.includes(friction);
        return completion(model, ordinaryProposal({ revised, through, avoid }));
      },
    });
    assert.deepEqual(runs.map(row => row.architectureId), ['approach-b', 'approach-a2']);
    for (const row of runs) {
      const context = `${name} / ${row.architectureId}`;
      assert.equal(row.rawModel.passed, Boolean(expectedStatus), context);
      assert.equal(row.passed, Boolean(expectedStatus), `${context} ${JSON.stringify(row.gates)}`);
      if (!expectedStatus) {
        assert.ok(row.rejectedPreferences.some(({ findings }) => findings.some(finding =>
          finding.field === 'through' && finding.reason === 'value_mismatch' &&
            finding.expected === '2026-10-02' && finding.submitted === '2026-09-25')), context);
        continue;
      }
      assert.equal(row.gates.requested_coverage.passed, true, context);
      assert.deepEqual(row.planningAudit.coverage.map(item => item.stage), ['initial', 'revised'], context);
      for (const coverage of row.planningAudit.coverage) {
        assert.equal(coverage.status, expectedStatus, context);
        assert.equal(coverage.horizon.weeks, weeks, context);
        assert.equal(coverage.outlookWeeks, weeks, context);
        assert.equal(coverage.horizon.through, through, context);
        assert.equal(coverage.confirmedRequestedThrough, '2026-10-02', context);
      }
    }
  }
});
