import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createArmMeter } from '../src/eval-v2/arm-meter.mjs';
import { ARMS, armMethods, createArmBridge, startArmSession } from '../src/eval-v2/arms.mjs';
import { loadCaseBundle } from '../src/eval-v2/case-schema.mjs';
import { checkJudgePacket, detectRunnerPlannerCopy } from '../src/eval-v2/contamination.mjs';
import { buildArchitectureMatrix, runCase } from '../src/eval-v2/orchestrator.mjs';
import { containsWords } from '../src/eval-v2/preload.mjs';
import { buildArchitectureReport } from '../src/eval-v2/report.mjs';
import { createEvalGateway } from '../src/foundation/eval-gateway.mjs';
import { EVAL_RUNNER_ORIGIN } from '../src/foundation/eval-transport.mjs';
import { createModelBudget } from '../src/foundation/model-budget.mjs';
import { packBundle, readBundle } from '../src/paired-replay/bundle.mjs';
import { createHttpRunnerAdapter, createReplaySourceAudit } from '../src/paired-replay/http-adapter.mjs';
import { runPortableReplay } from '../src/paired-replay/runner.mjs';
import { EVAL_ARM_LIMITS } from '../src/runners/single-agent/eval-session.mjs';
import { createOpenAICompatibleCompleter, startSingleAgentServer } from '../src/runners/single-agent/server.mjs';
import { startStateMachineServer } from '../src/runners/state-machine/server.mjs';
import { createStateMachineEvalSession, createStateMachinePairedSession } from '../src/runners/state-machine/session.mjs';

const model = 'local/typed-completions';
const chatPath = '/v1/chat/completions';
const decisionPath = '/v1/systemone';
const decisionModel = 'liquid/d1.2-ultra';
const decisionPin = { model: decisionModel, provider: 'openrouterDecision', endpoint: decisionPath };
const decisionRequest = { model: decisionModel, state: { task: 'Check the available evidence' },
  questions: [{ type: 'noul', criteria: { true: 'Enough evidence', false: 'Insufficient evidence' } }] };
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
const rawCompletion = content => ({ model, usage, choices: [{ message: { content } }] });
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
  const origin = 'http://127.0.0.1:' + gateway.server.address().port;
  return { ...gateway, origin, chatBaseUrl: origin + '/v1' };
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
  c3.request({ ...request, tools: [tool('list_calendar', {})] });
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

test('a retry blocked by the arm cap releases its SQLite reservation at zero cost', async t => {
  const ledger = await createModelBudget({ directory: await scratchDirectory(t) });
  t.after(() => ledger.close());
  let dispatched = 0;
  const gateway = await openGateway(t, {
    budget: ledger, routerRole: decisionPin,
    modelPolicies: { [decisionModel]: { pricing } },
    maxTransientRetries: 1, retryBaseDelayMs: 0,
    async fetchImpl() {
      dispatched++;
      return new Response('{}', { status: 503 });
    },
  });
  const meter = createArmMeter('H0', { comparisonProfile });
  gateway.inspectRunnerRequests(meter.request, { includeRetries: true });
  meter.beginTurn();
  const response = await postChat(gateway, decisionRequest, { route: decisionPath, role: 'router' });
  assert.equal(response.status, 422);
  assert.equal((await response.json()).error, 'Evaluator arm budget was violated');
  meter.endTurn();
  assert.equal(meter.compare([]).violation, 'server_completion_limit');
  assert.equal(dispatched, 1);
  assert.deepEqual(await ledger.summary({ role: 'agent' }), {
    observedUsd: 0, pendingCount: 0, unknownCount: 0, inputTokens: null, outputTokens: 0,
  });
  for (const role of ['operator', 'judge', 'agent']) {
    const { id } = await ledger.reserve({ role, estimatedUsd: 0.01 });
    await ledger.settle(id, { actualUsd: 0 });
  }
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
  meter.request({ ...request, tools: [tool('list_calendar', {})] });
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
  zero.bridge('preview_plan', { record: courseRecord }).completePreview();
  zero.bridge('propose_planning_context', { record: courseRecord });
  zero.endTurn();
  assert.equal(zero.lastTurnWasDeterministic(), true);
  assert.equal(zero.compare([counts(0, 0)]).failure, null);
});

const previewMethod = 'preview_plan';
const proposeMethod = 'propose_planning_context';
const candidate = { record: courseRecord };

function previewHarness({ previewError } = {}) {
  const methods = [];
  const meter = createArmMeter('C3', { comparisonProfile });
  const bridge = createArmBridge({ agent: { async call(method) {
    methods.push(method);
    if (method === proposeMethod) return { id: 'pending' };
    if (previewError) throw previewError;
    return { ok: true, plan: { near: [], future: [], outlook: [] } };
  } } }, 'student', 'C3', { meter });
  const begin = () => { meter.beginTurn(); bridge.beginTurn(); };
  begin();
  const receive = (response, ...tools) => {
    meter.request({ ...request, tools });
    meter.response(response);
  };
  const call = (method, args) => bridge.service.agent.call(method, { ...args, student: 'student' });
  return { meter, bridge, methods, receive, call, begin };
}

test('native proposals use the exact advertised tool, transport arguments and same-turn record', async () => {
  const preview = tool(previewMethod, candidate);
  const propose = tool(proposeMethod, candidate);
  const exact = previewHarness();
  exact.receive(toolCompletion(preview), preview);
  await exact.call(previewMethod, candidate);
  exact.receive(toolCompletion(propose), propose);
  assert.deepEqual(await exact.call(proposeMethod, candidate), { pendingReview: true });
  assert.deepEqual(exact.methods, [previewMethod, proposeMethod]);
  assert.equal(exact.bridge.submission.id, 'pending');
  assert.equal(exact.meter.compare([counts(2, 2)]).failure, null);
  await assert.rejects(exact.call(proposeMethod, candidate), { code: 'server_unexpected_bridge_call' });

  const changed = previewHarness();
  changed.receive(toolCompletion(propose), propose);
  await assert.rejects(changed.call(proposeMethod, { record: { ...courseRecord, targetHours: 3 } }),
    { code: 'server_unexpected_bridge_call' });
  assert.equal(changed.meter.compare([counts(1, 1)]).violation, 'server_unexpected_bridge_call');
  assert.deepEqual(changed.methods, []);

  const unadvertised = previewHarness();
  assert.throws(() => unadvertised.receive(toolCompletion(propose), preview), { code: 'server_tool_limit' });
  await assert.rejects(unadvertised.call(proposeMethod, candidate), { code: 'server_unexpected_bridge_call' });
  assert.deepEqual(unadvertised.methods, []);

  const earlier = previewHarness();
  earlier.receive(toolCompletion(preview), preview);
  await earlier.call(previewMethod, candidate);
  earlier.meter.endTurn();
  earlier.begin();
  earlier.receive(toolCompletion(propose), propose);
  await assert.rejects(earlier.call(proposeMethod, candidate), /Preview this exact candidate record before proposing it/);
  assert.equal(earlier.bridge.submission, null);
  assert.deepEqual(earlier.methods, [previewMethod]);
  assert.equal(earlier.meter.compare([counts(1, 1), counts(1, 1)]).failure, null);
});

test('adapter staging requires a successful preview with the current final action options', async () => {
  const different = previewHarness();
  const earlierCandidate = { ...candidate, preferredPeriod: 'morning' };
  const earlier = tool(previewMethod, earlierCandidate);
  different.receive(toolCompletion(earlier), earlier);
  await different.call(previewMethod, earlierCandidate);
  different.receive(completion({ ...proposal, options: { preferredPeriod: 'evening' } }));
  await assert.rejects(different.call(proposeMethod, candidate), { code: 'server_unexpected_bridge_call' });
  assert.equal(different.bridge.submission, null);
  assert.deepEqual(different.methods, [previewMethod]);

  const throwing = previewHarness({ previewError: new Error('Planner failed') });
  throwing.receive(completion(proposal));
  await assert.rejects(throwing.call(previewMethod, candidate), /Planner failed/);
  await assert.rejects(throwing.call(proposeMethod, candidate), { code: 'server_unexpected_bridge_call' });
  assert.equal(throwing.bridge.submission, null);
  assert.deepEqual(throwing.methods, [previewMethod]);
});

test('native preview rejects mutually exclusive scheduling options before reaching the planner', async () => {
  const { meter, methods, receive, call } = previewHarness();
  const conflicting = { ...candidate, allocation: 'course-coverage', focusCourse: courseRecord.courses[0].name };
  const preview = tool(previewMethod, conflicting);
  receive(toolCompletion(preview), preview);
  await assert.rejects(call(previewMethod, conflicting), /Choose course coverage or a single-course focus for this proposal/);
  assert.deepEqual(methods, []);
  assert.equal(meter.compare([counts(1, 1)]).failure, null);
});

test('a rejected native edit never stages and can recover through the final JSON action', async () => {
  const { meter, bridge, methods, receive, call } = previewHarness();
  const edited = structuredClone(candidate);
  edited.record.assumption = 'Private scratch notes';
  edited.record.courses[0].citation.quote = 'Private replacement evidence';
  const preview = tool(previewMethod, candidate);
  receive(toolCompletion(preview), preview);
  await call(previewMethod, candidate);
  const incorrect = tool(proposeMethod, edited);
  receive(toolCompletion(incorrect), incorrect);
  await assert.rejects(call(proposeMethod, edited), /Preview this exact candidate record before proposing it/);
  assert.deepEqual(methods, [previewMethod]);
  assert.equal(bridge.submission, null);
  assert.deepEqual(bridge.bridgeRejections, [{ method: proposeMethod, code: 'candidate_not_previewed',
    differingFields: ['assumption', 'courses[].citation.quote'] }]);

  receive(completion({ ...proposal, record: edited.record }));
  await call(previewMethod, edited);
  assert.deepEqual(await call(proposeMethod, edited), { pendingReview: true });
  assert.deepEqual(methods, [previewMethod, previewMethod, proposeMethod]);
  const observed = meter.compare([counts(3, 2)]);
  assert.equal(observed.turns[0].directedBridgeCalls, 2);
  assert.equal(observed.failure, null);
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

test('runCase meters a message-free System One router call and enforces its frozen endpoint', async t => {
  const bundle = await makeEvalBundle(t, 'compound_mixed_intent');
  const routed = { ...a2, roles: { primary: pin, router: decisionPin } };
  const calls = [];
  const gateway = await openGateway(t, {
    routerRole: decisionPin, modelPolicies: { [model]: { pricing }, [decisionModel]: { pricing } },
    async fetchImpl(url, { body }) {
      calls.push(new URL(url).pathname);
      if (url.endsWith(decisionPath)) {
        assert.deepEqual(JSON.parse(body), decisionRequest);
        return Response.json({ model: decisionModel, usage: { input_tokens: 9 }, answers: [true] });
      }
      return Response.json(completion(answer));
    },
  });
  const responses = [];
  const createSession = ({ completeChat }) => ({
    async prompt(text) {
      const response = await postChat(gateway, decisionRequest, { route: decisionPath, role: 'router' });
      responses.push(response.status);
      const router = await response.json();
      if (!response.ok) throw new Error(router.error);
      assert.deepEqual(router.answers, [true]);
      const primary = await completeChat({ ...request, messages: [{ role: 'user', content: text }] });
      const action = JSON.parse(primary.choices[0].message.content);
      return { question: null, failure: null, action,
        messages: [{ type: 'user', text }, { type: 'assistant', text: action.message }],
        turns: [{ ...counts(2, 0, 26, 11), spendUsd: router.usage.cost + primary.usage.cost }] };
    },
  });
  const [cell] = buildArchitectureMatrix({ stage: 'dev', bundles: [bundle], architectures: [routed] });
  const row = await runCase({ cell, gateway, createSession, operator: {}, planningAudit: true });
  assert.equal(row.failure, null, JSON.stringify(row));
  assert.deepEqual(responses, [200]);
  assert.deepEqual(calls, ['/api' + decisionPath, '/api' + chatPath]);
  assert.equal(row.roleTelemetry.router.calls, 1);
  assert.equal(row.roleTelemetry.router.inputTokens, 9);
  assert.equal(row.roleTelemetry.primary.calls, 1);
  assert.equal(row.serverTurns[0].completions, 2);
  assert.equal(row.planningAudit.requests.length, 1);
  assert.equal(row.planningAudit.requests[0].completion, 2);

  const wrongEndpoint = { ...routed, roles: { ...routed.roles, router: { ...decisionPin, endpoint: chatPath } } };
  const mismatch = await runCase({ cell: { ...cell, architecture: wrongEndpoint }, gateway, createSession, operator: {} });
  assert.equal(mismatch.status, 'compatibility_error');
  assert.deepEqual(mismatch.failure, { kind: 'compatibility', code: 'runner_pin_mismatch' });
  assert.deepEqual(responses, [200, 400]);
  assert.equal(calls.length, 2);

  let invoked = false;
  const contaminated = await runCase({ cell,
    createSession: ({ completeChat }) => ({ prompt: () => completeChat({ ...decisionRequest,
      state: { task: bundle.canaryGuid } }, { roleTag: 'router', routePath: decisionPath }) }),
    completeChat: async () => { invoked = true; return completion(answer); },
  });
  assert.deepEqual(contaminated.failure, { kind: 'quality', code: 'runner_contamination' });
  assert.equal(invoked, false);
  assert.equal(contaminated.roleTelemetry.router.calls, 0);
});

test('null-model manifests require zero-completion permission and block evaluator completions', async t => {
  const bundle = await makeEvalBundle(t, 'long_pdf_lookup');
  for (const allowZeroCompletionTurn of [undefined, false]) {
    assert.throws(() => buildArchitectureMatrix({ stage: 'dev', bundles: [bundle],
      architectures: [{ ...control, allowZeroCompletionTurn }] }), /nullModel requires allowZeroCompletionTurn/);
  }
  const [cell] = buildArchitectureMatrix({ stage: 'dev', bundles: [bundle], architectures: [control] });
  const row = await runCase({ cell, createSession: createStateMachineEvalSession });
  assert.equal(row.failure, null, JSON.stringify(row));
  assert.equal(row.outcome, 'honest_abstention');
  assert.equal(row.deterministicTurns, 2);
  assert.equal(row.spendUsd, 0);

  let dispatched = false;
  const blocked = await runCase({ cell,
    createSession: ({ completeChat }) => ({ prompt: () => completeChat(request) }),
    async completeChat() { dispatched = true; return completion(answer); },
  });
  assert.deepEqual(blocked.failure, { kind: 'budget', code: 'server_completion_limit' });
  assert.equal(blocked.deterministicTurns, 0);
  assert.equal(blocked.serverTurns[0].completions, 0);
  assert.equal(dispatched, false);

  const hybrid = { ...control, nullModel: false };
  const unavailable = await runCase({ cell: { ...cell, architecture: hybrid }, createSession: createStateMachineEvalSession });
  assert.equal(unavailable.status, 'infrastructure_error');
  assert.equal(unavailable.serverTurns.length, 0);
});

test('HTTP null controls reject a live runner and omit the runner token under Compose transport', async t => {
  const bundle = { student: 'student', locale: 'en', clock: evalClock };
  const bridge = { service: { agent: { allowedMethods: () => armMethods('C3') } } };
  const live = await startStateMachineServer({ ...control, model, nullModel: false,
    completeChat: async () => assert.fail('No live completion expected') });
  t.after(() => live.close());
  const options = { arm: 'C3', architecture: control, model, bundle, bridge, preload: { bytes: '{"pdfs":[]}' }, inspect() {} };
  await assert.rejects(startArmSession({ ...options, runnerUrl: live.url }), { code: 'runner_pin_mismatch' });

  const gateway = await openGateway(t);
  const runner = await startStateMachineServer({ ...control, model, transport: 'compose-eval' });
  t.after(() => runner.close());
  let startBody;
  const session = await startArmSession({ ...options, gateway, transport: 'compose-eval', runnerUrl: EVAL_RUNNER_ORIGIN,
    fetchImpl(url, init) {
      if (url.endsWith('/sessions')) startBody = JSON.parse(init.body);
      return fetch(url.replace(EVAL_RUNNER_ORIGIN, runner.url), init);
    },
  });
  try {
    assert.equal(session.engine.nullModel, true);
    assert.equal(Object.hasOwn(startBody, 'runnerToken'), false);
    assert.equal((await session.prompt('What do you know?')).turns[0].completions, 0);
  } finally {
    await session.close();
  }
});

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

test('architecture pairs distinguish ties, mutual failures and missing trials and preserve unknown spend', () => {
  const makeRow = (architecture, caseId, passed, spendUsd = 0.001) => ({
    architectureId: architecture.architectureId, arm: 'C3', caseId, repeat: 1, passed, spendUsd, status: 'completed',
  });
  const trials = [
    ['left_win', true, false], ['right_win', false, true], ['tie', true, true],
    ['both_failed', false, false], ['missing', true],
  ];
  const runs = trials.flatMap(([caseId, left, right]) => [makeRow(b, caseId, left, caseId === 'missing' ? null : 0.001),
    ...(right === undefined ? [] : [makeRow(a2, caseId, right)])]);
  const report = buildArchitectureReport({ runs, stage: 'dev' });
  assert.deepEqual(report.pairs, [{ left: b.architectureId, right: a2.architectureId,
    n: 4, leftWins: 1, rightWins: 1, ties: 1, bothFailed: 1, missing: 1,
    pairs: trials.map(([result]) => ({ caseId: result, repeat: 1, result })),
  }]);
  assert.equal(report.totals.spendUsd, null);
  assert.equal(report.totals.unknownSpendRuns, 1);
  assert.equal(report.byArchitecture[b.architectureId].spendUsd, null);
  assert.equal(report.byArchitecture[a2.architectureId].spendUsd, 0.004);
});

function assertAlternatingRequest({ messages, tools }) {
  assert.equal(tools, undefined);
  assert.equal(messages[0].role, 'system');
  assert.equal(messages.at(-1).role, 'user');
  for (const [index, message] of messages.slice(1).entries()) {
    assert.equal(message.role, index % 2 ? 'assistant' : 'user');
    assert.equal(message.tool_calls, undefined);
    assert.ok(message.content);
  }
}

const ask = { action: 'ask', question: { questions: [{ id: 'availability', question: 'Which evenings work?' }] } };
const stateMachineOptions = { student: 'student', clock: evalClock, locale: 'en', model };

test('C1 counts malformed lookup JSON and consumes its only lookup in parity with the arm meter', async () => {
  const malformed = rawCompletion('{"action": "needs_lookup",');
  for (const [followup, repeating] of [
    [completion(answer), false], [completion({ action: 'needs_lookup', ...lookupQuery }), true], [malformed, true],
  ]) {
    const meter = createArmMeter('C1', { comparisonProfile });
    const meteredResponses = [malformed, followup];
    const session = createStateMachineEvalSession({ ...stateMachineOptions, mode: 'lookup-and-repair', preload: '{}',
      bridgeCall: async () => assert.fail('The malformed lookup used the full allowance'),
      async completeChat(request) {
        assertAlternatingRequest(request);
        const isRepair = meteredResponses.length === 1;
        if (isRepair) assert.deepEqual(JSON.parse(request.messages.at(-1).content), {
          validationError: { code: 'invalid_json' },
        });
        const response = meteredResponses.shift();
        meter.request(request);
        if (isRepair && repeating) assert.throws(() => meter.response(response), { code: 'server_tool_limit' });
        else meter.response(response);
        return response;
      },
    });
    meter.beginTurn();
    const snapshot = await session.prompt('Could you check the manual for me?');
    meter.endTurn();
    const observed = meter.compare(snapshot.turns);
    assert.deepEqual(snapshot.failure, repeating ? { kind: 'budget', code: 'lookup_attempt_limit' } : null);
    assert.equal(snapshot.turns[0].toolAttempts, repeating ? 2 : 1);
    assert.equal(observed.turns[0].toolAttempts, snapshot.turns[0].toolAttempts);
    assert.deepEqual(observed.lookups.map(lookup => lookup.validation), repeating
      ? ['invalid_arguments', 'budget_rejected'] : ['invalid_arguments']);
    assert.equal(observed.failure, repeating ? 'server_tool_limit' : null);
    if (!repeating) assert.deepEqual(snapshot.action, answer);
  }
});

test('C3 rejects altered or reused JSON lookup authorization even with deterministic reads enabled', () => {
  const lookup = completion({ action: 'needs_lookup', ...lookupQuery });
  for (const reuse of [false, true]) {
    const meter = createArmMeter('C3', { comparisonProfile });
    meter.beginTurn();
    meter.request(request);
    meter.response(lookup);
    if (reuse) assert.equal(meter.bridge('read_synthetic_file', lookupQuery).completion, 1);
    const args = reuse ? lookupQuery : { ...lookupQuery, pageStart: 4 };
    assert.throws(() => meter.bridge('read_synthetic_file', args), { code: 'server_unexpected_bridge_call' });
    const observed = meter.compare([counts(1, 1)]);
    assert.equal(observed.modelLookupRequests, 1);
    assert.equal(observed.turns[0].toolAttempts, 1);
    assert.equal(observed.turns[0].directedBridgeCalls, Number(reuse));
  }
});

test('C3 A2 counts malformed JSON alongside two valid reads without charging the bridge twice', async () => {
  const meter = createArmMeter('C3', { comparisonProfile });
  const reads = [];
  const responses = [rawCompletion('{"action": "needs_lookup",'),
    completion({ action: 'needs_lookup', ...lookupQuery, pageStart: 4 }),
    completion({ action: 'needs_lookup', ...lookupQuery }), completion(answer)];
  const session = createStateMachineEvalSession({ ...stateMachineOptions, mode: 'tool-loop', preload: '{}',
    async completeChat(request) {
      if (responses.length === 3) assert.deepEqual(JSON.parse(request.messages.at(-1).content), { validationError: { code: 'invalid_json' } });
      const response = responses.shift();
      meter.request(request);
      meter.response(response);
      return response;
    },
    async bridgeCall(method, args) {
      reads.push(args);
      meter.bridge(method, args).validation = 'disclosed';
      return { isError: false, result: {} };
    },
  });
  meter.beginTurn();
  const snapshot = await session.prompt('Check the chapter for me.');
  meter.endTurn();
  assert.equal(snapshot.failure, null);
  assert.deepEqual(snapshot.action, answer);
  assert.equal(snapshot.turns[0].toolAttempts, 3);
  assert.deepEqual(reads, [{ ...lookupQuery, pageStart: 4 }, lookupQuery]);
  const observed = meter.compare(snapshot.turns);
  assert.equal(observed.failure, null);
  assert.equal(observed.modelLookupRequests, 3);
  assert.equal(observed.turns[0].directedBridgeCalls, 2);
  assert.deepEqual(observed.lookups.map(({ validation }) => validation), ['invalid_arguments', 'disclosed', 'disclosed']);
});

test('A2 repair receives an allowlisted bridge detail without private text or stack traces', async () => {
  const conflict = 'Choose course coverage or a single-course focus for this proposal';
  for (const [error, detail] of [
    [`${conflict}\nprivate token\n    at privateStack`, conflict],
    ['private token\n    at privateStack', 'validation_error'],
  ]) {
    const calls = [];
    const session = createStateMachineEvalSession({ ...stateMachineOptions, mode: 'tool-loop', preload: '{}',
      async completeChat(request) {
        if (!calls.length) return completion(proposal);
        assert.deepEqual(JSON.parse(request.messages.at(-1).content), {
          validationError: { code: 'preview_plan_rejected', detail },
        });
        return completion(answer);
      },
      async bridgeCall(method) {
        calls.push(method);
        return { isError: true, error };
      },
    });
    const snapshot = await session.prompt('Can you make a plan for me?');
    assert.deepEqual(snapshot.action, answer);
    assert.equal(snapshot.failure, null);
    assert.equal(snapshot.turns[0].completions, 2);
    assert.deepEqual(calls, [previewMethod]);
  }
});

test('Eval v2 state-machine repairs empty output and preview shortfalls across question transitions', async () => {
  const replies = [rawCompletion(''), completion(ask), completion(proposal), completion(ask), completion(answer)];
  const requests = [];
  const methods = [];
  const session = createStateMachineEvalSession({ ...stateMachineOptions, mode: 'tool-loop', preload: '{}',
    async completeChat(request) {
      assertAlternatingRequest(request);
      requests.push(request.messages);
      return replies.shift();
    },
    async bridgeCall(method) {
      methods.push(method);
      return { isError: false, result: { ok: false } };
    },
  });
  const first = await session.prompt('The week is getting away from me. Can you help?');
  assert.equal(first.failure, null, JSON.stringify(first));
  assert.equal(first.turns[0].completions, 2);
  assert.equal(requests[1].at(-2).content, '{}');
  assert.deepEqual(JSON.parse(requests[1].at(-1).content), { validationError: { code: 'invalid_json' } });

  const second = await session.answer(first.question.requestId, [{ custom: 'Wednesday after dinner.' }]);
  assert.equal(second.failure, null, JSON.stringify(second));
  assert.equal(second.turns[1].completions, 2);
  assert.deepEqual(requests[2].at(-1).content.split('\n'), [
    JSON.stringify({ answers: [{ custom: 'Wednesday after dinner.' }] }), 'Wednesday after dinner.',
  ]);
  assert.deepEqual(JSON.parse(requests[3].at(-1).content), { validationError: { code: 'preview_shortfall' } });
  assert.deepEqual(methods, ['preview_plan']);

  const cancelled = session.cancelQuestion(second.question.requestId);
  assert.equal(cancelled.question, null);
  assert.equal(cancelled.turns.length, 2);
  assert.throws(() => session.answer(second.question.requestId, [{ custom: 'Late evening.' }]), /no longer pending/);
  const final = await session.prompt('Leave the calendar as it is for now.');
  assert.equal(final.failure, null);
  assert.deepEqual(final.action, answer);
  assert.deepEqual(requests[4].at(-1).content.split('\n'), ['{"cancelled":true}', 'Leave the calendar as it is for now.']);
  assert.deepEqual(replies, []);
});

test('paired replay alternates evidence and user turns through answer and cancellation', async () => {
  const replies = [ask, ask, answer];
  const requests = [];
  const reads = [];
  const calendar = [{ summary: 'A standing appointment' }];
  const pages = { pages: [{ page: 1, text: 'Bounded PDF evidence' }] };
  const session = createStateMachinePairedSession({ ...stateMachineOptions,
    async completeChat(request) {
      assertAlternatingRequest(request);
      requests.push(request.messages);
      return completion(replies.shift());
    },
    async bridgeCall(method, args) {
      if (method === 'list_calendar') return { isError: false, result: calendar };
      if (method === 'list_synthetic_files') return { isError: false, result: [
        '01-ignore.bin', '02-manual.PDF', '03-broken.pdf', '04-notes.txt',
      ].map(name => ({ name, type: 'file' })) };
      assert.equal(method, 'read_synthetic_file');
      reads.push(args);
      if (args.path === '02-manual.PDF' && !args.pageStart) throw new Error('File too large');
      if (args.path === '02-manual.PDF') return { isError: false, result: pages };
      if (args.path === '03-broken.pdf') return { isError: true, error: 'Provider-specific detail' };
      assert.equal(args.path, '04-notes.txt');
      return { isError: false, result: 'Room changed to the south wing.' };
    },
  });
  const studentPrompt = 'Can you look around and tell me what changed?';
  const first = await session.prompt(studentPrompt);
  assert.equal(first.error, null, JSON.stringify(first));
  assert.deepEqual(reads, [{ path: '02-manual.PDF' }, { path: '02-manual.PDF', pageStart: 1, pageEnd: 3 },
    { path: '03-broken.pdf' }, { path: '03-broken.pdf', pageStart: 1, pageEnd: 3 }, { path: '04-notes.txt' }]);
  const firstMessages = requests[0];
  assert.deepEqual(JSON.parse(firstMessages[2].content), { action: 'needs_lookup', ...reads[1] });
  assert.deepEqual(JSON.parse(firstMessages[3].content), { lookupResult: { isError: false, result: pages } });
  assert.deepEqual(JSON.parse(firstMessages[5].content), { lookupResult: {
    isError: true, path: '03-broken.pdf', error: 'unreadable_file',
  } });
  assert.deepEqual(firstMessages.at(-1).content.split('\n'), [
    JSON.stringify({ lookupResult: { isError: false, result: 'Room changed to the south wing.' } }),
    JSON.stringify({ calendar }), studentPrompt,
  ]);
  const second = await session.answer(first.question.requestId, [{ selected: ['Wednesday'] }]);
  assert.equal(second.error, null, JSON.stringify(second));
  assert.equal(requests[1].at(-1).content, '{"answers":[{"selected":["Wednesday"]}]}\nWednesday');
  assert.equal(session.cancelQuestion(second.question.requestId).question, null);
  const final = await session.prompt('Please leave that question open for later.');
  assert.equal(final.error, null, JSON.stringify(final));
  assert.equal(requests[2].at(-1).content, '{"cancelled":true}\nPlease leave that question open for later.');
  assert.equal(reads.length, 5);
  assert.deepEqual(replies, []);
});

test('paired replay bounds workspace nesting, file count and delivered bytes', async () => {
  const manyFiles = Array.from({ length: 40 }, (_, index) => ({ name: `${index}.txt`, type: 'file' }));
  const deepFiles = [{ name: 'nested', type: 'directory' }, { name: 'notes.txt', type: 'file' }];
  for (const { entries, contents, files, reads, lists } of [
    { entries: manyFiles, contents: 'A note', files: 32, reads: 32, lists: 1 },
    { entries: deepFiles, contents: 'A note', files: 7, reads: 7, lists: 7 },
    { entries: manyFiles, contents: 'é'.repeat(60_000), files: 1, reads: 2, lists: 1 },
  ]) {
    const methods = [];
    let request;
    const session = createStateMachinePairedSession({ ...stateMachineOptions,
      async bridgeCall(method) {
        methods.push(method);
        if (method === 'list_synthetic_files') return { isError: false, result: entries };
        if (method === 'read_synthetic_file') return { isError: false, result: contents };
        assert.equal(method, 'list_calendar');
        return { isError: false, result: [] };
      },
      async completeChat(payload) { request = payload; return completion(answer); },
    });
    const snapshot = await session.prompt('Check the materials that came in this week.');
    assert.equal(snapshot.error, null, JSON.stringify(snapshot));
    assertAlternatingRequest(request);
    assert.equal(request.messages.filter(({ role }) => role === 'assistant').length, files);
    assert.equal(methods.filter(method => method === 'read_synthetic_file').length, reads);
    assert.equal(methods.filter(method => method === 'list_synthetic_files').length, lists);
    assert.ok(Buffer.byteLength(JSON.stringify(request.messages.slice(1))) < 200_000);
  }
});

test('architecture aliases are removed from judge packets and blocked at the Role B1 boundary', async t => {
  const bundle = await makeEvalBundle(t, 'compound_mixed_intent');
  const peer = 'approach-peer-routed';
  const harness = 'state-machine-http-v1';
  const router = { ...decisionPin, model: 'local/distinct-route-test' };
  const routed = { ...a2, roles: { primary: pin, router } };
  const [cell] = buildArchitectureMatrix({ stage: 'dev', bundles: [bundle],
    architectures: [routed, { ...b, architectureId: peer }] });
  const packets = [];
  const aliases = [router.model, 'distinct-route-test', 'd1.2-ultra', harness, peer];
  const message = `The information is incomplete. ${aliases.join(' / ')}`;
  const row = await runCase({ cell, createSession: createStateMachineEvalSession,
    completeChat: async () => completion({ ...answer, message }), onBlindedPacket: packet => packets.push(packet),
  });
  assert.equal(row.failure, null, JSON.stringify(row));
  assert.equal(row.exchanges[0].action.message, message);
  assert.equal(packets.length, 1);
  assert.deepEqual(checkJudgePacket(packets[0], aliases), { clean: true, findings: [] });
  assert.match(packets[0].transcript.at(-1).text, /The information is incomplete\. \[redacted\]/);

  const requirements = { ...cell, architecture: { ...routed, roles: { primary: pin, router: decisionPin } } };
  const gateway = { origin: 'http://127.0.0.1:1', operatorToken: 'offline-operator-token' };
  let dispatched = 0;
  for (const alias of [decisionModel, 'd1.2-ultra', harness, peer]) {
    const row = await runCase({ cell: requirements, gateway, operatorProviderPin: 'offline-provider',
      createSession: createStateMachineEvalSession,
      completeChat: async () => completion({ ...ask, message: `Availability check from ${alias}.` }),
      async fetchImpl() { dispatched++; return Response.json(completion(null)); },
    });
    assert.deepEqual(row.failure, { kind: 'quality', code: 'operator_leak' }, alias);
  }
  assert.equal(dispatched, 0);
});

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
  const runner = await startStateMachineServer({ ...a2, model, mode: 'scripted', async completeChat(request) {
    assertAlternatingRequest(request);
    const { messages } = request;
    audit.observeRequest(messages);
    const last = messages.at(-1).content;
    if (last.endsWith(manifest.request) || last === manifest.operator.correction) {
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
