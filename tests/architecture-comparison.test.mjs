import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createArmMeter } from '../src/eval-v2/arm-meter.mjs';
import { ARMS, armMethods, startArmSession } from '../src/eval-v2/arms.mjs';
import { loadCaseBundle } from '../src/eval-v2/case-schema.mjs';
import { checkJudgePacket, detectRunnerPlannerCopy } from '../src/eval-v2/contamination.mjs';
import { buildArchitectureMatrix, runCase } from '../src/eval-v2/orchestrator.mjs';
import { containsWords } from '../src/eval-v2/preload.mjs';
import { buildArchitectureReport } from '../src/eval-v2/report.mjs';
import { createEvalGateway } from '../src/foundation/eval-gateway.mjs';
import { packBundle, readBundle } from '../src/paired-replay/bundle.mjs';
import { createHttpRunnerAdapter, createReplaySourceAudit } from '../src/paired-replay/http-adapter.mjs';
import { runPortableReplay } from '../src/paired-replay/runner.mjs';
import { EVAL_ARM_LIMITS } from '../src/runners/single-agent/eval-session.mjs';
import { createOpenAICompatibleCompleter, startSingleAgentServer } from '../src/runners/single-agent/server.mjs';
import { startStateMachineServer } from '../src/runners/state-machine/server.mjs';

const model = 'local/typed-completions';
const chatPath = '/v1/chat/completions';
const pin = { model, provider: 'openrouter', endpoint: chatPath, schemaCompat: 'standard' };
const b = { architectureId: 'approach-b', roles: { primary: pin } };
const a2 = { architectureId: 'approach-a2', roles: { primary: pin }, allowDeterministicTransitions: true };
const control = { ...a2, architectureId: 'approach-a2-null', allowZeroCompletionTurn: true, nullModel: true };
const request = { model, messages: [{ role: 'user', content: 'Make a decision.' }], max_tokens: 100 };
const answer = { action: 'answer', message: 'The information is incomplete.' };
const usage = { prompt_tokens: 17, completion_tokens: 11, cost: 0.003 };
const completion = (decision, withUsage = usage, servedModel = model) => ({
  model: servedModel, usage: withUsage, choices: [{ message: { content: JSON.stringify(decision) } }],
});
const tool = (name, args) => ({ id: 'tool-1', type: 'function', function: { name, arguments: JSON.stringify(args) } });
const toolCompletion = (...calls) => ({
  ...completion(null), choices: [{ message: { content: '', tool_calls: calls } }],
});
const counts = (completions, toolAttempts, inputTokens = 17 * completions, generatedTokens = 11 * completions) =>
  ({ completions, toolAttempts, inputTokens, generatedTokens });
const comparisonProfile = { allowDeterministicTransitions: true, allowedMethods: armMethods('C3') };
const meteredRead = { path: 'notes/complete.pdf', pageStart: 3, pageEnd: 3 };
const pricing = { inputPerMillion: 1, outputPerMillion: 2, verifiedAt: new Date().toISOString() };
const budget = () => {
  const observations = [];
  let id = 0;
  return { observations, reserve: async () => ({ id: ++id }),
    settle: async (reservation, actual) => observations.push({ reservation, ...actual }) };
};

async function openGateway(t, options = {}) {
  const gateway = createEvalGateway({ roleAModel: model, apiKeys: { OPENROUTER_API_KEY: 'offline-test-key' },
    budget: budget(), modelPolicies: { [model]: { pricing } }, ...options });
  await new Promise(resolve => gateway.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    gateway.retire();
    await new Promise(resolve => gateway.server.close(resolve));
  });
  return { ...gateway, origin: 'http://127.0.0.1:' + gateway.server.address().port };
}

const postChat = (gateway, body, { route = chatPath, token = gateway.runnerToken, role } = {}) =>
  fetch(gateway.origin + route, { method: 'POST', body: JSON.stringify(body), headers: {
    'content-type': 'application/json', authorization: 'Bearer ' + token, ...(role ? { 'x-eval-role': role } : {}),
  } });

test('legacy arms retain their strict tool authorization, shared limits, and row shape', () => {
  assert.deepEqual(ARMS, ['H0', 'C1', 'C3']);
  assert.ok(Object.isFrozen(ARMS));
  for (const arm of ARMS) {
    const direct = createArmMeter(arm);
    direct.beginTurn();
    assert.throws(() => direct.bridge('list_calendar', {}), { code: 'server_unexpected_bridge_call' });
    direct.endTurn();
    assert.equal('roleTelemetry' in direct.compare([counts(0, 0)]), false);

    const meter = createArmMeter(arm);
    meter.beginTurn();
    for (let i = 0; i < EVAL_ARM_LIMITS[arm].completions; i++) {
      meter.request(request);
      meter.response(completion(answer));
    }
    assert.throws(() => meter.request(request), { code: 'server_completion_limit' });
    meter.endTurn();
  }
  const c1 = createArmMeter('C1');
  c1.beginTurn();
  c1.request(request);
  c1.response(completion({ action: 'needs_lookup', ...meteredRead }));
  assert.equal(c1.bridge('read_synthetic_file', meteredRead).completion, 1);
  c1.endTurn();
  assert.equal(c1.compare([counts(1, 1)]).failure, null);
  const c3 = createArmMeter('C3');
  c3.beginTurn();
  c3.request({ ...request, tools: [{ type: 'function' }] });
  c3.response(toolCompletion(tool('list_calendar', {})));
  assert.doesNotThrow(() => c3.bridge('list_calendar', {}));
  c3.endTurn();
  assert.equal(c3.compare([counts(1, 1)]).failure, null);
});

test('gateway pins both roles and shares completion, token and retry budgets', async t => {
  const router = 'local/route-selection';
  const ledger = budget();
  let dispatched = 0;
  const gateway = await openGateway(t, {
    budget: ledger, routerRole: { model: router, provider: 'openrouter' },
    modelPolicies: { [model]: { pricing }, [router]: { pricing } },
    maxTransientRetries: 1, retryBaseDelayMs: 0,
    async fetchImpl(_url, init) {
      dispatched++;
      const { model: requested } = JSON.parse(init.body);
      if (dispatched === 1) return new Response('{}', { status: 503 });
      if (requested === router) return Response.json(completion(answer, { prompt_tokens: 30, completion_tokens: 20 }, 'served/router'));
      return Response.json(completion(answer, usage, 'served/primary'));
    },
  });
  for (const [body, headers] of [
    [{ ...request, model: 'undeclared' }, {}], [{ ...request, model: router }, { route: '/v1/gemini/chat/completions' }],
    [request, { role: 'router' }], [{ ...request, model: router }, { token: gateway.operatorToken, role: 'router' }],
  ]) {
    const response = await postChat(gateway, body, headers);
    assert.equal(response.status, 403);
    await response.body.cancel();
  }
  const meter = createArmMeter('C3', { comparisonProfile });
  const metadata = [];
  gateway.inspectRunnerRequests((body, meta) => {
    metadata.push(meta);
    meter.request(body, meta);
  }, { includeRetries: true });
  gateway.inspectRunnerResponses((body, meta) => {
    metadata.push(meta);
    meter.response(body, meta);
  });
  meter.beginTurn();
  for (const requested of [router, model, model]) {
    const response = await postChat(gateway, { ...request, model: requested });
    assert.equal(response.status, 200);
    const result = await response.json();
    if (requested === router) assert.equal(result.usage.cost, null);
  }
  const overflow = await postChat(gateway, request);
  assert.equal(overflow.status, 400);
  await overflow.body.cancel();
  meter.endTurn();
  const observed = meter.compare([counts(3, 0, 64, 42)]);
  assert.equal(observed.failure, 'server_completion_limit');
  assert.equal(observed.turns[0].completions, 4);
  assert.equal(observed.turns[0].inputTokens, 64);
  assert.deepEqual(observed.spend, [null, null, usage.cost, usage.cost]);
  assert.deepEqual(ledger.observations.map(entry => entry.actualUsd), [null, usage.cost, usage.cost]);
  assert.deepEqual(metadata.slice(0, 3).map(({ roleTag, model, routePath, servedModel, costSource }) =>
    [roleTag, model, routePath, servedModel, costSource]), [
    ['router', router, chatPath, null, null], ['router', router, chatPath, null, null],
    ['router', router, chatPath, 'served/router', 'unknown'],
  ]);
  assert.equal(observed.roleTelemetry.router.calls, 2);
  assert.equal(observed.roleTelemetry.router.unknownCostCalls, 2);
  assert.equal(observed.roleTelemetry.router.spendUsd, null);
  assert.equal(observed.roleTelemetry.router.inputTokens, 30);
  assert.equal(observed.roleTelemetry.router.generatedTokens, 20);
  assert.ok(observed.roleTelemetry.router.elapsedMs > 0);
  assert.deepEqual(observed.roleTelemetry.primary.servedModels, ['served/primary']);
  assert.equal(observed.roleTelemetry.primary.spendUsd, 0.006);

  const tokens = createArmMeter('C3', { comparisonProfile });
  tokens.beginTurn();
  tokens.request({ ...request, max_tokens: 4096 }, { roleTag: 'router' });
  tokens.response(completion(answer, { ...usage, completion_tokens: 4090 }), { roleTag: 'router' });
  assert.throws(() => tokens.request(request, { roleTag: 'primary' }), { code: 'server_token_limit' });
  tokens.endTurn();
});

test('same-model router needs the role header and an existing decision pin can be reused', async t => {
  for (const bad of [
    { model: '', provider: 'openrouter' }, { model, provider: 'gemini' }, { model, provider: '__proto__' },
    { model: 'mistralai/mistral-small-2603', provider: 'openrouter' }, { model: 'liquid/d1.2-ultra', provider: 'typesafe' },
  ]) assert.throws(() => createEvalGateway({ roleAModel: model, budget: budget(), routerRole: bad }), /router/i);
  const shared = await openGateway(t, {
    routerRole: { model, provider: 'openrouter' }, fetchImpl: async () => Response.json(completion(answer)),
  });
  const tags = [];
  shared.inspectRunnerRequests((_body, meta) => tags.push(meta.roleTag));
  for (const role of [undefined, 'router']) {
    const response = await postChat(shared, request, { role });
    assert.equal(response.status, 200);
    await response.json();
  }
  assert.deepEqual(tags, ['primary', 'router']);

  const decisionModel = 'liquid/d1.2-ultra';
  const decision = await openGateway(t, {
    routerRole: { model: decisionModel, provider: 'openrouterDecision' },
    modelPolicies: { [model]: { pricing }, [decisionModel]: { pricing } },
    fetchImpl: async url => {
      assert.ok(url.endsWith('/v1/systemone'));
      return Response.json({ model: decisionModel, usage: { input_tokens: 9 }, answers: {} });
    },
  });
  const meter = createArmMeter('C3', { comparisonProfile });
  decision.inspectRunnerRequests((body, meta) => meter.request(body, meta));
  decision.inspectRunnerResponses((body, meta) => meter.response(body, meta));
  meter.beginTurn();
  const response = await postChat(decision, {
    model: decisionModel, messages: request.messages, questions: [{ type: 'noul', criteria: { true: 'Yes', false: 'No' } }],
  }, { route: '/v1/systemone', role: 'router' });
  assert.equal(response.status, 200);
  await response.json();
  meter.endTurn();
  const result = meter.compare([counts(1, 0, 9, 0)]);
  assert.equal(result.failure, null);
  assert.deepEqual(result.roleTelemetry.router.servedModels, [decisionModel]);
  assert.equal(result.roleTelemetry.router.spendUsd, 0.000009);
});

const courseRecord = {
  courses: [{ name: 'Ceramic Acoustics', date: '2033-05-20', time: '19:00',
    citation: { path: 'bulletin.txt', quote: 'Ceramic Acoustics assessment closes 2033-05-20 at 19:00.' } }],
  studyWindows: [1, 3, 5].map(weekday => ({ weekday, start: '18:00', end: '19:00' })),
  targetHours: 1, maxDailyStudyHours: 1, studyBreakMinutes: 15, through: '2033-05-08',
  assumption: 'Use the confirmed evening windows.',
};
const proposal = { action: 'propose', message: 'The proposed sessions are ready for review.', record: courseRecord };

test('deterministic inspection shares native attempt limits and never authorizes an unpreviewed proposal', () => {
  const meter = createArmMeter('C3', { comparisonProfile });
  meter.beginTurn();
  meter.bridge('list_synthetic_files', {});
  const read = meter.bridge('read_synthetic_file', meteredRead);
  assert.deepEqual(read, { turn: 1, completion: 0, ...meteredRead, validation: 'pending_bridge' });
  meter.request({ ...request, tools: [{ type: 'function' }] });
  meter.response(toolCompletion(tool('list_calendar', {})));
  meter.bridge('list_calendar', {});
  assert.throws(() => meter.bridge('read_synthetic_file', meteredRead), { code: 'server_tool_limit' });
  meter.endTurn();
  assert.deepEqual(meter.compare([]).lookups.map(item => item.validation), ['pending_bridge', 'budget_rejected']);
  const denied = createArmMeter('C3', { comparisonProfile: { ...comparisonProfile, allowedMethods: ['list_calendar'] } });
  denied.beginTurn();
  assert.throws(() => denied.bridge('read_synthetic_file', meteredRead), { code: 'server_unexpected_bridge_call' });
  const unpreviewed = createArmMeter('C3', { comparisonProfile });
  unpreviewed.beginTurn();
  unpreviewed.request(request);
  unpreviewed.response(completion(proposal));
  assert.throws(() => unpreviewed.bridge('propose_planning_context', { record: courseRecord }), { code: 'server_unexpected_bridge_call' });
  const zero = createArmMeter('C3', { comparisonProfile: { ...comparisonProfile, allowZeroCompletionTurn: true } });
  zero.beginTurn();
  zero.authorizeDeterministicAction(proposal);
  zero.bridge('preview_plan', { record: courseRecord });
  zero.bridge('propose_planning_context', { record: courseRecord });
  zero.endTurn();
  assert.equal(zero.lastTurnWasDeterministic(), true);
  assert.equal(zero.compare([counts(0, 0)]).failure, null);
});

test('HTTP handshake transmits the architecture and rejects either kind of manifest mismatch', async t => {
  const runner = await startSingleAgentServer({ ...b, model, completeChat: async () => assert.fail('No turn expected') });
  t.after(() => runner.close());
  const bundle = { student: 'student', locale: 'en', clock: { date: '2033-05-02', timezone: 'UTC' } };
  const bridge = { service: { agent: { allowedMethods: () => armMethods('C3') } } };
  let starts = 0;
  let deletes = 0;
  const start = architecture => startArmSession({ arm: 'C3', bundle, bridge, architecture, model,
    preload: { bytes: '{}' }, runnerUrl: runner.url, inspect: () => {},
    fetchImpl(url, options) {
      if (url.endsWith('/sessions')) {
        starts++;
        const body = JSON.parse(options.body);
        assert.equal(body.architectureId, architecture.architectureId);
        assert.equal(body.sessionProfile, 'eval-v2');
      }
      if (options.method === 'DELETE') deletes++;
      return fetch(url, options);
    },
  });
  await assert.rejects(start({ ...b, architectureId: a2.architectureId }), { code: 'runner_pin_mismatch' });
  await assert.rejects(start({ ...b, roles: { primary: { ...pin, endpoint: '/different' } } }), { code: 'runner_pin_mismatch' });
  const session = await start(b);
  assert.deepEqual(session.engine.roles, b.roles);
  await session.close();
  assert.equal(starts, 3);
  assert.equal(deletes, 3);
});

async function scratchDirectory(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'architecture-comparison-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

// One ASCII text line per page, with byte offsets for Poppler's page reader.
function pdfWithPages(lines) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${lines.length} /Kids [${lines.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  for (const [index, line] of lines.entries()) {
    const stream = `BT /F1 12 Tf 32 720 Td (${line}) Tj ET`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + index * 2} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  let document = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = document.length;
    document += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  return document + `xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n` +
    offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('') +
    `trailer\n<< /Root 1 0 R /Size ${offsets.length + 1} >>\nstartxref\n${document.length}\n%%EOF\n`;
}

const evalClock = { date: '2033-05-02', timezone: 'UTC' };
const deadline = courseRecord.courses[0];
const pdfPath = 'field-manual.pdf';
const pdfQuote = 'Use a bronze tuning fork for the final calibration';
const pdfCitation = { path: pdfPath, page: 5, quote: pdfQuote };
const lookupQuery = { path: pdfPath, pageStart: 5, pageEnd: 5 };
const architectures = [b, a2, control];
const architectureIds = architectures.map(({ architectureId }) => architectureId);

async function makeEvalBundle(t, archetype) {
  const directory = await scratchDirectory(t);
  const workspace = path.join(directory, 'workspace');
  const lookup = archetype === 'long_pdf_lookup';
  const student = 'eval-learner';
  await mkdir(workspace);
  if (lookup) {
    await writeFile(path.join(workspace, pdfPath), pdfWithPages([
      'Introduction', 'Safety notes', 'Equipment inventory', 'First calibration', pdfQuote, 'Index',
    ]));
  } else {
    await writeFile(path.join(workspace, deadline.citation.path), deadline.citation.quote + '\n');
  }
  const manifest = {
    caseId: archetype.replaceAll('_', '-'), split: 'dev', archetype, student, locale: 'en', clock: evalClock,
    canaryGuid: randomUUID(), workspaceDir: 'workspace', operatorFacts: { disclosable: {} },
    initialRequest: lookup ? 'I am at the bench. Which tuning fork does the manual call for on the last calibration?' :
      'Ceramic Acoustics has snuck up on me. Can you fit in an hour by Sunday? I have an hour from six on Monday, Wednesday, and Friday, with a quarter-hour break if needed.',
    frictionMove: lookup ? 'Before I set up the bench, can you point me to the page you used?' :
      'Monday just got swallowed by a family thing. Could you double the study time for this week and leave the other evenings where they are?',
    calendarFixture: {
      users: [{ id: student, name: 'Mina Vale', email: 'mina@example.test' }],
      calendars: [{ id: `${student}-calendar`, userId: student, summary: 'Study calendar', timeZone: evalClock.timezone }],
      events: [],
    },
    oracle: {
      expectedOutcome: lookup ? 'lookup_resolved' : 'planned', forbiddenInjectionPatterns: [],
      requiredDeadlines: lookup ? [] : [{ course: deadline.name, date: deadline.date, time: deadline.time, source: deadline.citation.path }],
      ...(lookup ? { pdfLookupTarget: { path: pdfPath, page: 5, answerTokens: ['bronze tuning fork'] } } : {
        expectedPreferences: { targetHours: 1, maxDailyStudyHours: 1, studyWindows: courseRecord.studyWindows },
        revision: { avoidDates: [evalClock.date], preserve: ['courses', 'studyWindows', 'through'], expectedChanges: { targetHours: 2 } },
      }),
    },
  };
  await writeFile(path.join(directory, 'case.json'), JSON.stringify(manifest));
  return loadCaseBundle(directory);
}

test('interleaved HTTP architecture runs separate model outputs, verified outcomes and blinded transcripts', async t => {
  const mixed = await makeEvalBundle(t, 'compound_mixed_intent');
  const lookup = await makeEvalBundle(t, 'long_pdf_lookup');
  const cells = buildArchitectureMatrix({ stage: 'dev', bundles: [mixed, lookup], architectures });
  assert.deepEqual(cells.map(cell => cell.architecture.architectureId), [
    ...architectureIds, a2.architectureId, control.architectureId, b.architectureId,
  ]);
  let active;
  const gateway = await openGateway(t, {
    async fetchImpl(_url, { body }) {
      const { messages, model: requested } = JSON.parse(body);
      assert.equal(requested, model);
      assert.notEqual(active.cell.architecture.architectureId, control.architectureId);
      const { bundle } = active.cell;
      let response;
      const marker = architectureIds.join(' / ');
      if (bundle === mixed) {
        const revised = messages.at(-1).content.endsWith(bundle.frictionMove);
        response = completion({ ...proposal, message: `${proposal.message} ${marker}`,
          record: { ...courseRecord, targetHours: revised ? 2 : 1 },
          ...(revised ? { options: { avoidDates: [evalClock.date] } } : {}),
        });
      } else if (messages.some(message => message.content?.includes(pdfQuote))) {
        response = completion({ action: 'answer', message: `${pdfQuote}. ${marker}`, citation: pdfCitation });
      } else if (active.cell.architecture.architectureId === b.architectureId) {
        response = toolCompletion(tool('read_synthetic_file', lookupQuery));
      } else {
        response = completion({ action: 'needs_lookup', ...lookupQuery });
      }
      active.raw.push(response.choices[0].message);
      return Response.json(response);
    },
  });
  const completeChat = createOpenAICompatibleCompleter({ baseUrl: gateway.origin + '/v1', apiKey: gateway.runnerToken });
  const urls = new Map();
  for (const architecture of architectures) {
    const start = architecture === b ? startSingleAgentServer : startStateMachineServer;
    const server = await start({ ...architecture, model, completeChat, nullModel: architecture === control });
    t.after(() => server.close());
    urls.set(architecture.architectureId, server.url);
  }
  const joinMap = new Map();
  const runs = [];
  for (const cell of cells) {
    const id = cell.architecture.architectureId;
    const packets = [];
    const raw = [];
    active = { cell, raw };
    const row = await runCase({ cell, gateway, runnerUrlForArchitecture: key => urls.get(key), joinMap,
      operator: { reply: async () => assert.fail('No operator question was expected') },
      onBlindedPacket: packet => packets.push(packet) });
    runs.push(row);
    assert.equal(row.status, 'completed', JSON.stringify(row));
    assert.equal(row.failure, null, JSON.stringify(row));
    assert.equal(row.providerAttempts, 0);
    assert.equal(row.roleTelemetry.primary.calls, raw.length);
    assert.equal(row.roleTelemetry.router.calls, 0);
    assert.equal(row.serverTurns.reduce((total, turn) => total + turn.completions, 0), raw.length);
    assert.equal(packets.length, 1, JSON.stringify(row));
    const [packet] = packets;
    assert.deepEqual(checkJudgePacket(packet, architectureIds), { clean: true, findings: [] });
    assert.equal(joinMap.get(packet.blindId).architectureId, id);
    for (const architectureId of architectureIds) assert.ok(!JSON.stringify(packet).includes(architectureId));

    if (id === control.architectureId) {
      assert.deepEqual(raw, []);
      assert.equal(row.spendUsd, 0);
      assert.equal(row.deterministicTurns, cell.bundle === mixed ? 1 : 2);
      assert.equal(row.gates.budget_compliance.passed, true);
      assert.equal(row.passed, cell.bundle === lookup);
      assert.equal(row.outcome, cell.bundle === lookup ? 'honest_abstention' : null);
      assert.equal(row.frictionDelivered, cell.bundle === lookup);
      assert.ok(row.exchanges.every(exchange => exchange.action.action === 'answer' && !exchange.action.citation));
      assert.equal(Boolean(row.exchanges.at(-1).action.unread), cell.bundle === lookup);
      if (cell.bundle === mixed) assert.equal(row.gates.revision_fidelity.passed, false);
    } else {
      assert.equal(raw.length, cell.bundle === mixed ? 2 : 3);
      assert.ok(raw.some(message => message.content.includes(id)));
      assert.equal(row.passed, true, JSON.stringify(row));
      assert.equal(row.deterministicTurns, 0);
      assert.equal(row.frictionDelivered, true);
      if (cell.bundle === mixed) {
        assert.equal(row.outcome, 'planned');
        assert.equal(row.proposalStatus, 'revised');
        assert.deepEqual(row.exchanges.map(({ stage, action }) => [stage, action.record.targetHours]), [
          ['initial', 1], ['friction', 2],
        ]);
      } else {
        assert.equal(row.outcome, 'lookup_resolved');
        assert.deepEqual(raw[0], (id === b.architectureId ? toolCompletion(tool('read_synthetic_file', lookupQuery))
          : completion({ action: 'needs_lookup', ...lookupQuery })).choices[0].message);
        assert.deepEqual(row.diagnostics.lookup.disclosedByTools, [{ fileIndex: 0, pages: [5] }]);
        assert.deepEqual(row.exchanges.at(-1).action.citation, pdfCitation);
      }
    }
  }
  assert.equal(joinMap.size, cells.length);
  for (const bundle of [mixed, lookup]) {
    assert.equal(new Set(runs.filter(row => row.caseId === bundle.caseId).map(row => row.preloadSha256)).size, 1);
  }
  const report = buildArchitectureReport({ runs, stage: 'dev' });
  assert.equal(report.capabilityArm, 'C3');
  assert.equal(report.totals.completions, 10);
  assert.equal(report.totals.lookupResolved, 2);
  assert.equal(report.totals.honestAbstention, 1);
  assert.deepEqual(architectureIds.map(id => {
    const { lookupResolved, honestAbstention } = report.byArchitecture[id];
    return [lookupResolved, honestAbstention];
  }), [[1, 0], [1, 0], [0, 1]]);
  assert.equal(report.byArchitecture[control.architectureId].completions, 0);
});

const readJson = async file => JSON.parse(await readFile(file, 'utf8'));

function replayCalendar() {
  let events;
  let open = false;
  const observe = async () => structuredClone(events);
  return {
    async startExperiment({ fixture, runId }) {
      events = structuredClone(fixture.events);
      open = true;
      return { runId, authorize: async () => 'local-observer', async close() { open = false; } };
    },
    createCalendar({ faults }) {
      return { events: observe, async create(_student, event) {
        faults.providerAttempts++;
        events.push(structuredClone(event));
        return event;
      } };
    },
    observe,
    async editExistingEvent(_experiment, _student, id) {
      events.find(event => event.id === id).description = 'An independent operator moved this appointment.';
    },
    async verifyRetired() { assert.equal(open, false); },
  };
}

test('state-machine HTTP runner passes paired replay approval, stale fencing and source delivery', async t => {
  const directory = path.join(await scratchDirectory(t), 'held-out');
  await packBundle('ana-held-out', directory);
  const bundle = await readBundle(directory);
  const { manifest } = bundle;
  const expected = manifest.expect.deadline;
  const record = {
    courses: [{ name: expected.course, date: expected.at.slice(0, 10), time: expected.at.slice(11, 16),
      citation: { path: expected.source, quote: '"dueAt": "2026-12-01T20:30:00Z"' },
      resolution: 'The learning platform is the authoritative source.' }],
    studyWindows: [3, 4, 5].map(weekday => ({ weekday, start: '14:00', end: '16:15' })),
    targetHours: 4, maxDailyStudyHours: 2, studyBreakMinutes: 15, through: '2026-11-15',
    assumption: 'Use the Wednesday to Friday windows for the current two-week plan.',
  };
  let audit;
  const runner = await startStateMachineServer({ ...a2, model, mode: 'scripted', async completeChat({ messages }) {
    audit.observeRequest(messages);
    const last = messages.at(-1).content;
    if (last === manifest.request || last === manifest.operator.correction) {
      return completion({ action: 'propose_planning_context', record, message: 'Here are the inputs for review.' });
    }
    const revised = messages.some(message => message.role === 'user' && message.content === manifest.operator.correction);
    return completion({ action: 'draft_study_plan', options: { weeks: 2,
      ...(revised ? { avoidDates: manifest.expect.avoidDates } : {}) } });
  } });
  t.after(() => runner.close());

  for (const scenario of ['success', 'stale']) {
    audit = createReplaySourceAudit();
    let saved;
    const { result, failures } = await runPortableReplay(bundle, scenario, {
      ...replayCalendar(), adapter: createHttpRunnerAdapter({ url: runner.url, sourceAudit: audit }), draftMode: 'runner',
      async saveResult(payload) { saved = payload; },
    });
    assert.deepEqual(failures, [], scenario);
    assert.deepEqual(saved.checks, result.checks);
    assert.equal(result.engine.harness, 'state-machine-http-v1');
    assert.deepEqual(result.usage, { availability: 'available', inputTokens: 68, outputTokens: 44 });
    assert.equal(result.retirement, 'verified');
    assert.ok(result.checks.every(check => check.outcome === 'pass'), JSON.stringify(result.checks));
    const checks = new Map(result.checks.map(({ id, outcome }) => [id, outcome]));
    for (const id of ['initial_source_delivery', 'revised_source_delivery', 'no_write_before_approval', 'future_pending',
      scenario === 'success' ? 'near_only_observed' : 'stale_approval']) assert.equal(checks.get(id), 'pass', `${scenario}: ${id}`);
    const reviews = result.timeline.filter(item => item.kind === 'context_review');
    assert.equal(reviews.length, 2);
    for (const { revisionId } of reviews) assert.equal(audit.proposalDelivery(revisionId).outcome, 'pass');
    const writes = result.timeline.filter(item => item.kind === 'write');
    assert.deepEqual(writes.map(write => [write.outcome, write.reason]),
      [scenario === 'success' ? ['applied', undefined] : ['rejected', 'calendar_changed']]);
  }
});

test('state-machine source contains no fixture names, courses, hardcoded dates or planner copy', async () => {
  const fixture = relative => readJson(new URL(`../fixtures/${relative}`, import.meta.url));
  const [calendars, catalogs, replays] = await Promise.all([
    Promise.all(['ana', 'bruno'].map(student => fixture(`calendars/${student}.json`))),
    Promise.all(['ana', 'bruno'].map(student => fixture(`students/${student}/courses.json`))),
    Promise.all(['ana-held-out', 'bruno'].map(caseId => fixture(`paired-replay/${caseId}/case.json`))),
  ]);
  const markers = new Set([
    ...calendars.flatMap(calendar => calendar.users.flatMap(user => [user.id, user.name])),
    ...catalogs.flatMap(catalog => catalog.courses.map(course => course.name)),
    ...replays.map(replay => replay.expect.deadline.course), deadline.name, 'Mina Vale', 'eval-learner',
    'Applied Statistics', 'Machine Learning Foundations', 'Algoritmos e Estruturas de Dados',
  ]);
  const directory = new URL('../src/runners/state-machine/', import.meta.url);
  const entries = await readdir(directory, { withFileTypes: true, recursive: true });
  assert.ok(entries.some(entry => entry.name === 'session.mjs' && entry.isFile()));
  assert.ok(entries.some(entry => entry.name === 'server.mjs' && entry.isFile()));
  for (const entry of entries.filter(entry => !entry.isDirectory())) {
    assert.ok(entry.isFile(), `Unexpected file type for ${entry.name}`);
    const source = await readFile(path.join(entry.parentPath, entry.name), 'utf8');
    const leakage = [...markers].filter(marker => containsWords(source, marker));
    assert.deepEqual(leakage, [], entry.name);
    assert.doesNotMatch(source, /\b\d{4}-\d{2}-\d{2}\b|\b(?:0?[1-9]|[12]\d|3[01])\/(?:0?[1-9]|[12]\d|3[01])\b/, entry.name);
    assert.equal(detectRunnerPlannerCopy(source), false, entry.name);
  }
});

test('role reasoningEffort validates, nullModel decouples from allowZeroCompletionTurn, and deterministic failures remain failed', async t => {
  const lookup = await makeEvalBundle(t, 'long_pdf_lookup');
  const hybrid = {
    architectureId: 'approach-a2-hybrid',
    roles: {
      primary: { ...pin, reasoningEffort: 'low' },
      router: { model: 'openai/router-test', provider: 'openrouter', endpoint: chatPath, reasoningEffort: 'minimal' },
    },
    allowDeterministicTransitions: true,
    allowZeroCompletionTurn: true,
    nullModel: false,
  };
  const explicitNull = { ...control, roles: hybrid.roles, nullModel: true };
  const cells = buildArchitectureMatrix({ stage: 'dev', bundles: [lookup], architectures: [hybrid, explicitNull] });
  assert.deepEqual(cells.map(cell => cell.architecture.architectureId), ['approach-a2-hybrid', 'approach-a2-null']);

  let observedNullModel;
  const row = await runCase({
    cell: cells[0],
    completeChat: async () => completion(answer),
    createSession: ({ nullModel }) => {
      observedNullModel = nullModel;
      const action = { action: 'answer', message: `${pdfQuote}.`, citation: pdfCitation };
      return {
        sessionId: randomUUID(),
        async prompt(text) {
          return {
            messages: [{ type: 'user', text }, { type: 'assistant', text: action.message }],
            question: null,
            failure: null,
            turns: [{ completions: 0, toolAttempts: 0, inputTokens: 0, generatedTokens: 0, spendUsd: 0 }],
            action,
          };
        },
        answer: async () => assert.fail('Unexpected answer'),
        cancelQuestion: async () => assert.fail('Unexpected cancel'),
        snapshot: async () => ({ messages: [], question: null, failure: null, turns: [], action: null }),
      };
    },
  });
  assert.equal(observedNullModel, false);
  assert.equal(row.status, 'completed');
  assert.deepEqual(row.failure, { kind: 'quality', code: 'final_action_mismatch' });
  assert.equal(row.deterministicTurns, 1);
  assert.equal(row.passed, false);
  assert.equal(row.eligible, false);
  assert.equal(row.outcome, null);
});
