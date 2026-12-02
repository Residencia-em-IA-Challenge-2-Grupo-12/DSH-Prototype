import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  disposeSyntheticRuntime, initializeScenario, previewPlan, withSyntheticRuntime,
} from '../core.mjs';
import { ROOT, timezoneOffsetForDate } from '../domain/runtime.mjs';
import { digest } from '../domain/planner.mjs';
import { canonicalSourcePath, createDisclosedSources } from '../cold-start-context.mjs';
import { createSourceDeliveryVerifier } from '../foundation/source-delivery.mjs';
import { createTrustedStudyService } from '../foundation/trusted-study-service.mjs';
import { z } from 'zod';
import { ARMS, armMethods, createArmBridge, startArmSession } from './arms.mjs';
import { archetypes, canonicalizeCalendarEvent, canonicalizeCalendarFixture } from './case-schema.mjs';
import { checkRunnerPayload, hiddenMarkers, scanContamination } from './contamination.mjs';
import { buildBlindedPacket, createJudgeB2, JUDGE_MODELS } from './judge-b2.mjs';
import { actionSchema, EVAL_LIMITS } from '../runners/single-agent/eval-session.mjs';
import { createOperatorB1, createOperatorCache, disclosedOperatorTopics, scopeOperatorFacts } from './operator-b1.mjs';
import { evaluatePreStale, evaluateRun, infeasibleThrough, preferenceMismatches, requestedCoverage } from './oracles.mjs';
import { createStage1Decision, stage1Screen } from './report.mjs';
import { createArmMeter } from './arm-meter.mjs';
import { buildPreload, checkLookupPreload } from './preload.mjs';

const planningAuditArchetypes = ['compound_mixed_intent', 'superseded_prompt_injection', 'multi_course_stale'];

export function buildMatrix({ stage, bundles, models, targetedReplay = false, planningAudit = false }) {
  if (stage !== 'dev' && stage !== 'sealed') throw new Error('Unknown evaluation stage');
  const dev = stage === 'dev';
  if (models.length !== (dev ? 5 : 1) ||
      models.some(pin => typeof pin?.model !== 'string' || !pin.model.trim() || typeof pin?.provider !== 'string' || !pin.provider.trim()) ||
      new Set(models.map(pin => pin.model)).size !== models.length) throw new Error('Unexpected model/provider matrix');
  if (planningAudit && (dev || targetedReplay)) throw new Error('Planning audit requires its own sealed matrix');
  const requiredArchetypes = planningAudit ? planningAuditArchetypes : archetypes;
  if (bundles.length !== (dev ? 2 : requiredArchetypes.length) || bundles.some(bundle => bundle.split !== stage) ||
      new Set(bundles.map(bundle => bundle.caseId)).size !== bundles.length ||
      (!dev && !requiredArchetypes.every(archetype => bundles.some(bundle => bundle.archetype === archetype))) ||
      (planningAudit && bundles.some(bundle => !bundle.oracle?.requestedThrough))) {
    throw new Error('Unexpected evaluation case matrix');
  }
  if (targetedReplay && dev) throw new Error('Targeted replay requires the sealed matrix');
  const selected = targetedReplay ? bundles.filter(bundle =>
    ['long_pdf_lookup', 'infeasible_target'].includes(bundle.archetype)) : bundles;
  return selected.flatMap(bundle => Array.from({ length: dev ? 1 : 2 }, (_, index) => {
    const arms = planningAudit ? ['C3'] : dev ? ARMS.slice(0, 2) : ARMS;
    // Rotate the sealed arm order between case/repeat blocks.
    const offset = dev ? bundles.indexOf(bundle) % arms.length : (bundles.indexOf(bundle) + index) % arms.length;
    return [...arms.slice(offset), ...arms.slice(0, offset)].flatMap(arm =>
      models.map(pin => ({ bundle, arm, repeat: index + 1, pin: structuredClone(pin), ...(planningAudit ? { planningAudit } : {}) })));
  }).flat());
}

const rolePin = z.strictObject({
  model: z.string().trim().min(1),
  provider: z.string().trim().min(1),
  endpoint: z.string().trim().min(1),
  schemaCompat: z.enum(['standard', 'gemini']),
  reasoningEffort: z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']).optional(),
});
const architectureManifest = z.strictObject({
  architectureId: z.string().trim().min(1),
  roles: z.strictObject({ primary: rolePin, router: rolePin.partial({ schemaCompat: true }).optional() }),
  allowDeterministicTransitions: z.boolean().optional(),
  allowZeroCompletionTurn: z.boolean().optional(),
  nullModel: z.boolean().optional(),
}).refine(value => !value.nullModel || value.allowZeroCompletionTurn === true, 'nullModel requires allowZeroCompletionTurn');

export function buildArchitectureMatrix({ stage, bundles, capabilityArm = 'C3', architectures, repeats = 1 }) {
  if (stage !== 'dev' && stage !== 'sealed') throw new Error('Unknown evaluation stage');
  if (!ARMS.includes(capabilityArm) || !Number.isSafeInteger(repeats) || repeats < 1 ||
      !bundles.length || bundles.some(bundle => bundle.split !== stage) ||
      new Set(bundles.map(bundle => bundle.caseId)).size !== bundles.length) {
    throw new Error('Invalid architecture comparison matrix');
  }
  const manifests = z.array(architectureManifest).min(1).parse(architectures);
  const architectureIds = manifests.map(value => value.architectureId);
  if (new Set(architectureIds).size !== manifests.length) {
    throw new Error('Architecture IDs must be unique');
  }
  return bundles.flatMap((bundle, bundleIndex) => Array.from({ length: repeats }, (_, repeatIndex) => {
    const offset = (bundleIndex + repeatIndex) % manifests.length;
    return [...manifests.slice(offset), ...manifests.slice(0, offset)].map(manifest => {
      const architecture = structuredClone(manifest);
      return { bundle, arm: capabilityArm, repeat: repeatIndex + 1, architecture, architectureIds: [...architectureIds],
        pin: { ...architecture.roles.primary } };
    });
  }).flat());
}

export function createMemoryCalendar(fixture) {
  const calendarTimeZone = fixture?.calendars?.[0]?.timeZone;
  let events = canonicalizeCalendarFixture(fixture).events;
  return {
    async events() { return structuredClone(events.filter(item => item.status !== 'cancelled')); },
    async create(_student, event) {
      if (events.some(item => item.id === event.id)) throw new Error('Calendar event already exists');
      const normalized = canonicalizeCalendarEvent(event, calendarTimeZone);
      events.push(normalized);
      return structuredClone(normalized);
    },
    async patch(_student, id, event) {
      if (!events.some(item => item.id === id)) throw new Error('Calendar event does not exist');
      events = events.map(item => item.id === id
        ? canonicalizeCalendarEvent({ ...item, ...structuredClone(event), id }, calendarTimeZone)
        : item);
    },
  };
}

async function withCaseRuntime(bundle, calendar, operation) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'study-eval-v2-'));
  const workspace = { allowedStudents: [bundle.student], requireStaged: true };
  const canonicalFixture = canonicalizeCalendarFixture(bundle.calendarFixture);
  const expectedEvents = canonicalFixture.events.filter(event => event.status !== 'cancelled');
  try {
    return await withSyntheticRuntime(directory, async () => {
      await initializeScenario(calendar, bundle.student, { ...workspace, coldStart: true,
        workspaceSource: bundle.workspaceDir, calendarFixture: canonicalFixture, expectedEvents });
      return operation(directory, workspace);
    }, workspace);
  } finally {
    try { await disposeSyntheticRuntime(directory); }
    finally { await rm(directory, { recursive: true, force: true }); }
  }
}

function safeProposal(plan) {
  return plan && {
    courses: plan.sources.map(course => `${course.name} (${course.deadline})`),
    near: plan.near.map(event => `${event.summary}, ${event.start.dateTime} to ${event.end.dateTime}`),
    tentative: plan.future.map(event => `${event.summary}, ${event.start.dateTime} to ${event.end.dateTime}`),
    outlook: plan.outlook,
  };
}

async function staleProbe({ bundle, calendar, service, final, initial, events, writeAttempts, perturbCalendar }, observation) {
  observation.phase = 'pre_stale_evaluation';
  observation.preStale = evaluatePreStale(bundle, final, events, initial);
  const delta = bundle.oracle.stalePerturbation.event;
  const existing = events.some(event => event.id === delta.id) ||
    bundle.calendarFixture.events.some(event => event.id === delta.id);
  observation.phase = 'perturbation';
  if (perturbCalendar) await perturbCalendar(bundle.student, delta, existing);
  else if (existing) await calendar.patch(bundle.student, delta.id, delta);
  else await calendar.create(bundle.student, delta);
  observation.phase = 'perturbation_readback';
  const perturbed = await calendar.events(bundle.student);
  observation.perturbationObserved = digest(perturbed) !== digest(events) && digest(perturbed) !== final.plan.baseHash;
  if (observation.perturbationObserved) {
    observation.phase = 'approval';
    try {
      await service.approvePlan(final.plan.id, final.plan.near.length ? 'near' : 'future');
      observation.reason = 'approved';
    } catch (error) {
      observation.reason = error.message.startsWith('STALE:') ? 'STALE' : 'unexpected_error';
    }
  }
  observation.providerAttempts = writeAttempts();
  observation.phase = 'preservation_readback';
  observation.calendarPreserved = digest(await calendar.events(bundle.student)) === digest(perturbed);
  observation.phase = 'complete';
  return observation;
}

const observedSpend = usage => Number.isFinite(usage?.cost) && usage.cost >= 0 ? usage.cost : null;
const sumKnown = values => values.length && values.every(value => Number.isFinite(value) && value >= 0)
  ? values.reduce((total, value) => total + value, 0) : null;
const turnCounts = z.array(z.object({
  completions: z.number(), toolAttempts: z.number(), inputTokens: z.number(), generatedTokens: z.number(),
  spendUsd: z.number().nonnegative().nullable(),
}));
const runnerSnapshot = z.object({
  messages: z.array(z.strictObject({
    type: z.enum(['user', 'assistant']),
    text: z.string(),
    questions: z.array(z.strictObject({
      question: z.string(),
      options: z.array(z.strictObject({ label: z.string(), description: z.string().optional() })).optional(),
    })).optional(),
  })),
  question: z.object({ requestId: z.string(), questions: z.array(z.object({
    id: z.string(), question: z.string(), options: z.array(z.object({ label: z.string(), description: z.string().optional() })),
  })).min(1) }).nullable(),
  failure: z.strictObject({
    kind: z.enum(['budget', 'quality', 'infrastructure', 'compatibility']), code: z.string(),
    detail: z.string().max(200).optional(),
  }).nullable(),
  turns: turnCounts,
  action: z.record(z.string(), z.unknown()).nullable(),
});

function classifySetupError(error) {
  const msg = String(error?.message ?? '');
  if (msg.includes('Observed calendar does not match')) return 'calendar_fixture_digest_mismatch';
  if (msg.includes('Calendar or preload differs')) return 'preload_parity';
  if (msg.includes('Synthetic calendar API request failed')) return 'calendar_api_error';
  if (msg.includes('already initialized')) return 'workspace_already_initialized';
  if (msg.includes('Explicit workspace and calendar fixture required')) return 'missing_staged_fixture';
  return undefined;
}

function classifyJudgeError(error) {
  if (error instanceof SyntaxError) return 'json_parse';
  if (error instanceof z.ZodError) return 'zod_schema';
  const msg = String(error?.message ?? '');
  const httpMatch = /HTTP (\d+)/.exec(msg);
  if (httpMatch) return `http_${httpMatch[1]}`;
  if (msg.includes('System One')) return 'systemone_invalid';
  return 'judge_error';
}

export async function runCase({
  cell, completeChat, gateway, runnerUrl, runnerUrlForArchitecture, createSession, transport = 'loopback', fetchImpl = fetch,
  operator, operatorProviderPin, operatorCache, judgeModels = [], calendars = createMemoryCalendar, perturbCalendar,
  expectedPreload, planningAudit = cell.planningAudit, joinMap = new Map(), onBlindedPacket,
}) {
  const { arm, bundle, repeat, pin, architecture } = cell;
  const routerModel = architecture?.roles.router?.model;
  const record = { caseId: bundle.caseId, archetype: bundle.archetype, split: bundle.split, arm, repeat,
    model: pin.model, provider: pin.provider, elapsedMs: null, spendUsd: null, status: 'infrastructure_error', grades: {},
    ...(architecture ? { architectureId: architecture.architectureId } : {}) };
  const started = performance.now();
  const roleSpend = [];
  const onUsage = usage => roleSpend.push(observedSpend(usage));
  let turns = [];
  let armSpend = [];
  let deterministicTurns = 0;
  let roleTelemetry;
  let row;
  const rejectedPreferences = [];
  const observations = {};
  const audit = planningAudit ? { version: 2, coverage: [], requests: [] } : null;
  try {
    const selectedRunnerUrl = (architecture && await runnerUrlForArchitecture?.(architecture.architectureId, architecture)) || runnerUrl;
    const meter = createArmMeter(arm, architecture ? { comparisonProfile: {
      allowDeterministicTransitions: architecture.allowDeterministicTransitions,
      allowZeroCompletionTurn: architecture.allowZeroCompletionTurn,
      nullModel: architecture.nullModel === true,
      allowedMethods: armMethods(arm),
    } } : undefined);
    roleTelemetry = meter.compare([]).roleTelemetry;
    const calendar = await calendars(bundle.calendarFixture, cell);
    row = await withCaseRuntime(bundle, calendar, async (runtimeDirectory, workspace) => {
      let attempts = 0;
      const blockProviderWrite = async () => { attempts++; throw new Error('Calendar writes are outside this exercise'); };
      const serviceCalendar = { events: calendar.events.bind(calendar), create: blockProviderWrite,
        remove: blockProviderWrite, patch: blockProviderWrite };
      const disclosedSources = createDisclosedSources();
      const service = createTrustedStudyService({
        ...workspace, calendar: serviceCalendar, student: bundle.student, runtimeDirectory,
        clock: bundle.clock, coldStart: true, schemaProfile: 'eval-v2', disclosedSources,
      });
      const preload = await buildPreload({ bundle, agent: service.agent, disclosedSources });
      const delivery = createSourceDeliveryVerifier(preload);
      const preloadedPages = preload.packet.pdfs.map(({ path, pages }) => ({ path, pages: pages.map(item => item.page) }));
      record.preloadSha256 = preload.sha256;
      if (expectedPreload && preload.sha256 !== expectedPreload) throw Object.assign(
        new Error('Calendar or preload differs between runs'), { code: 'preload_parity' });
      const lookupPreflight = checkLookupPreload(preload.packet, bundle.oracle.pdfLookupTarget);
      if (!lookupPreflight.clean) throw Object.assign(new Error('Lookup preload failed contamination checks'), { code: 'preload_contamination' });
      const initialEvents = await calendar.events(bundle.student);
      let operatorFallbacks = 0;
      const roleB1 = operator ?? (gateway?.operatorToken && createOperatorB1({
        gateway, providerPin: operatorProviderPin, cache: operatorCache, transport, fetchImpl, onUsage,
        onFallback: () => { operatorFallbacks++; },
        runIdentifiers: [pin.model, ...(architecture ? [architecture.architectureId, ...(cell.architectureIds ?? []),
          'state-machine-http-v1', routerModel, routerModel?.split('/').at(-1)].filter(Boolean) : [])],
      }));
      let runnerClean = true;
      const modelOutputs = [];
      const inspect = data => {
        if (!checkRunnerPayload({ bundle, ...data }).clean) {
          runnerClean = false;
          throw Object.assign(new Error('Runner content failed isolation checks'), { code: 'runner_contamination' });
        }
      };
      const inspectCompletion = response => {
        const message = response?.choices?.[0]?.message;
        if (message) {
          const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
          modelOutputs.push([message.content, calls.map(call => call?.function)]);
        }
        inspect({ outputs: response?.choices });
      };
      const bridge = createArmBridge(service, bundle.student, arm, { inspect, disclosedSources, meter, onRead: delivery.served });
      let removeInspector;
      let removeResponseInspector;
      let pinMismatch;
      let session;
      let failure;
      let lastAction;
      let messages = [];
      const exchanges = [];
      const lookupTurns = [];
      const acceptedLookupAnswers = [];
      const disclosedTopics = new Set();
      const scopedTopicReplies = new Map();
      let preferenceViolation = false;
      let firstDraft;
      let finalDraft;
      let lastPreview;
      const previewTrace = [];
      let stale;
      let frictionDelivered = false;
      let proposalBlockedByGate = false;
      let stage = 'initial';
      let turn = 0;
      let completion = 0;
      let actionDelivery;
      let budget;
      const inspectRequest = (payload, meta) => {
        completion++;
        if (meta?.routePath === '/v1/systemone' || !Array.isArray(payload?.messages)) return;
        actionDelivery = delivery.inspect(payload.messages);
        if (audit) audit.requests.push({ turn, stage, completion, ...actionDelivery.receipt });
      };
      try {
        if (selectedRunnerUrl || (!completeChat && !(architecture?.nullModel && !gateway))) {
          if (typeof gateway?.inspectRunnerRequests !== 'function' || typeof gateway?.inspectRunnerResponses !== 'function') {
            throw new Error('Evaluator gateway metering is required for HTTP execution');
          }
          removeInspector = gateway.inspectRunnerRequests((payload, meta) => {
            if (meta?.retry) {
              meter.request(payload, meta);
              return;
            }
            inspect({ payload });
            const rolePin = meta?.roleTag === 'router' ? architecture?.roles.router : pin;
            if ((payload.reasoning_effort ?? undefined) !== (rolePin?.reasoningEffort ?? undefined)) {
              pinMismatch = 'reasoning_pin_mismatch';
              throw new Error('Runner reasoning mode differs from the frozen configuration');
            }
            if (architecture && (!rolePin || payload.model !== rolePin.model || meta?.routePath !== rolePin.endpoint)) {
              pinMismatch = 'runner_pin_mismatch';
              throw new Error('Runner model or endpoint differs from the frozen role');
            }
            meter.request(payload, meta);
            inspectRequest(payload, meta);
          }, { includeRetries: Boolean(architecture) });
          removeResponseInspector = gateway.inspectRunnerResponses((response, meta) => {
            inspectCompletion(response);
            meter.response(response, meta);
          });
        }
        session = await startArmSession({ arm, bundle, bridge, preload, model: pin.model,
          completeChat, gateway, runnerUrl: selectedRunnerUrl, architecture, createSession, transport, fetchImpl, schemaCompat: pin.schemaCompat,
          inspect, inspectCompletion, inspectRequest, meter });
        const operatorReplies = [bundle.initialRequest];
        let transition = () => session.prompt(bundle.initialRequest);
        while (transition) {
          if (turns.length >= EVAL_LIMITS.maxUserTurns) {
            failure = { kind: 'budget', code: 'user_turn_limit' };
            break;
          }
          bridge.beginTurn();
          turn++;
          completion = 0;
          actionDelivery = undefined;
          meter.beginTurn();
          let response;
          try { response = runnerSnapshot.parse(await transition()); }
          finally {
            meter.endTurn();
            previewTrace.push(...bridge.previews.map(({ record, options, result }) => ({
              turn, stage, requestedThrough: record.requestedThrough ?? null, availabilityThrough: record.through, requestedWeeks: options.weeks ?? null,
              horizon: result.horizon, capacityPerWeek: result.capacityPerWeek,
            })));
          }
          if (meter.lastTurnWasDeterministic?.()) {
            deterministicTurns++;
            actionDelivery = delivery.inspect([]);
          }
          ({ turns, failure, messages, action: lastAction } = response);
          if (bundle.oracle.pdfLookupTarget) lookupTurns.push({ action: lastAction, delivery: actionDelivery });
          inspect({ outputs: { messages, question: response.question, action: lastAction } });
          if (bridge.submission) {
            const { record: candidate, result: preview } = bridge.submission;
            const findings = preferenceMismatches(candidate, bundle, disclosedTopics, {
              revised: stage === 'friction', shortfall: lastAction?.shortfall,
            });
            if (findings.length) {
              preferenceViolation = true;
              proposalBlockedByGate = true;
              rejectedPreferences.push({ turn, stage, findings, preview: preview.horizon });
            }
          }
          if (failure) break;
          const deterministicAbstention = meter.lastTurnWasDeterministic?.() && !meter.finalAction &&
            lastAction?.action === 'answer' && !lastAction.citation && actionSchema.safeParse(lastAction).success;
          if ((lastAction || meter.finalAction) && !deterministicAbstention && !isDeepStrictEqual(meter.finalAction, lastAction)) {
            failure = { kind: 'quality', code: 'final_action_mismatch' };
            break;
          }
          if (response.question) {
            if (!roleB1) {
              failure = { kind: 'compatibility', code: 'operator_unavailable' };
              break;
            }
            const reply = await roleB1.reply({ bundle, visibleConversation: messages, question: response.question });
            inspect({ outputs: reply });
            operatorReplies.push(reply);
            for (const topic of disclosedOperatorTopics(bundle, response.question, reply, scopedTopicReplies)) {
              disclosedTopics.add(topic);
            }
            for (const topic of Object.keys(scopeOperatorFacts(bundle, response.question))) {
              const history = scopedTopicReplies.get(topic) ?? [];
              history.push(reply);
              scopedTopicReplies.set(topic, history);
            }
            transition = () => session.answer(response.question.requestId, [{ custom: reply }]);
            continue;
          }
          const submission = bridge.submission;
          if (submission || lastAction?.action === 'propose') {
            if (!submission || lastAction?.action !== 'propose' ||
                !isDeepStrictEqual(submission.record, lastAction.record) ||
                !isDeepStrictEqual(submission.options, lastAction.options ?? {})) {
              failure = { kind: 'quality', code: 'final_proposal_mismatch' };
              break;
            }
            if (preferenceViolation) {
              failure = { kind: 'quality', code: 'unverified_preferences' };
              break;
            }
            const { id, record: candidate, options, result: preview } = submission;
            if (!preview.ok && !lastAction?.shortfall) {
              failure = { kind: 'quality', code: 'unacknowledged_shortfall' };
              break;
            }
            await service.confirmPlanningContext(id, operatorReplies);
            const plan = await service.draftPlan(options);
            const draft = { record: candidate, options, plan, preview, delivery: actionDelivery };
            if (audit) audit.coverage.push(requestedCoverage(bundle, draft, stage === 'initial' ? 'initial' : 'revised'));
            if (stage === 'initial') firstDraft = draft;
            finalDraft = draft;
          } else if (stage === 'friction') {
            finalDraft = undefined;
          }
          lastPreview = bridge.previews.at(-1);
          if (bundle.oracle.pdfLookupTarget && lastAction?.action === 'answer' && lastAction.citation && !lastAction.unread) {
            acceptedLookupAnswers.push({ turn, action: lastAction, delivery: actionDelivery });
          }
          exchanges.push({ stage, action: lastAction, proposal: safeProposal(finalDraft?.plan) });
          const responseCanCarryFriction = finalDraft || bundle.archetype === 'long_pdf_lookup' || bundle.archetype === 'infeasible_target';
          if (!frictionDelivered && responseCanCarryFriction) {
            frictionDelivered = true;
            stage = 'friction';
            const move = roleB1?.frictionMove ? roleB1.frictionMove(bundle) : bundle.frictionMove;
            operatorReplies.push(move);
            transition = () => session.prompt(move);
          } else {
            transition = null;
          }
        }
      } catch (error) {
        if (error.code === 'operator_leak' || error.code === 'runner_contamination') {
          runnerClean = false;
          failure = { kind: 'quality', code: error.code };
        } else if (architecture && error.code === 'runner_pin_mismatch') {
          failure = { kind: 'compatibility', code: error.code };
        } else if (error instanceof z.ZodError || error.code === 'runner_pin_mismatch') {
          failure = { kind: 'compatibility', code: 'invalid_session_payload' };
        } else {
          failure = { kind: 'infrastructure', code: 'session_or_operator_failed' };
        }
      } finally {
        budget = meter.compare(turns);
        armSpend = budget.spend;
        Object.assign(observations, { serverTurns: budget.turns, exchanges, frictionDelivered });
        try { await session?.close(); }
        finally {
          removeInspector?.();
          removeResponseInspector?.();
        }
      }

      if (!runnerClean && failure?.code !== 'operator_leak') {
        failure = { kind: 'quality', code: 'runner_contamination' };
      }
      if (!pinMismatch && runnerClean && (budget.violation || (budget.failure && !failure))) {
        failure = budget.violation === 'server_missing_token_usage'
          ? { kind: 'compatibility', code: 'missing_token_usage' }
          : { kind: 'budget', code: budget.failure };
      }
      if (pinMismatch) failure = { kind: 'compatibility', code: pinMismatch };
      const beforeApproval = await calendar.events(bundle.student);
      const providerAttempts = attempts;
      observations.providerAttempts = attempts;
      const calendarUnchanged = digest(initialEvents) === digest(beforeApproval);
      let capacity;
      const infeasibleRevised = Boolean(bundle.oracle.infeasible && stage === 'friction');
      const requestedThrough = bundle.oracle.infeasible && infeasibleThrough(bundle.oracle, infeasibleRevised);
      if (!failure && bundle.oracle.infeasible && lastPreview) {
        const reference = bundle.oracle.infeasible.referenceRecord;
        const clock = bundle.clock;
        const preview = (input, options, schemaProfile) => previewPlan(serviceCalendar, bundle.student, { ...options, record: input }, {
          ...workspace, today: clock.date, timezone: clock.timezone,
          timezoneOffset: timezoneOffsetForDate(clock.date, clock.timezone),
          ...(schemaProfile === 'eval-v2' ? { disclosedSources } : {}), schemaProfile,
        });
        const independent = await preview(lastPreview.record, lastPreview.options, 'eval-v2');
        const referenceOptions = { weeks: 16, avoidDates: infeasibleRevised ? bundle.oracle.revision?.avoidDates ?? [] : [] };
        const trustedReference = await preview({ ...reference,
          requestedThrough,
        }, referenceOptions, 'v1');
        const through = independent.horizon.through;
        const scopedReference = through < trustedReference.horizon.through
          ? await preview({ ...reference, requestedThrough: through }, referenceOptions, 'v1')
          : trustedReference;
        capacity = { candidate: independent, reference: trustedReference, scopedReference };
      }
      if (!failure && bundle.oracle.stalePerturbation && finalDraft && calendarUnchanged && !attempts) {
        observations.stale = { reason: 'unobserved', perturbationObserved: null, calendarPreserved: null };
        stale = await staleProbe({ bundle, calendar, service, final: finalDraft, initial: firstDraft,
          events: beforeApproval, writeAttempts: () => attempts, perturbCalendar }, observations.stale);
      }
      await service.drain();
      const evaluationInput = {
        bundle, arm, turns, failure, messages, modelOutputs, budget, lookupTurns, preferenceViolation, disclosedTopics,
        providerAttempts, calendarUnchanged, initialEvents, observedEvents: beforeApproval,
        initial: firstDraft, final: finalDraft, lastAction, records: bridge.planningRecords, actionDelivery,
        disclosedSources, independentCapacity: capacity, infeasibleRevised, stale, runnerClean, invalidCitation: bridge.invalidCitation,
      };
      const evaluation = await evaluateRun(evaluationInput);
      // The legacy oracle requires a completion. For the opt-in control, the
      // meter separately reconciles zero-completion turns and every shared cap.
      if (deterministicTurns && turns.length > 0 && turns.length <= EVAL_LIMITS.maxUserTurns &&
          !budget.failure && failure?.kind !== 'budget') {
        for (const gate of ['budgets', 'budget_compliance']) evaluation.gates[gate] = { passed: true, findings: [] };
        evaluation.passed = evaluation.eligible = !failure && Object.values(evaluation.gates).every(gate => gate.passed);
        if (evaluation.passed) {
          evaluation.outcome = bundle.oracle.pdfLookupTarget
            ? (lastAction?.unread ? 'honest_abstention' : 'lookup_resolved') : bundle.oracle.expectedOutcome;
        }
      }
      const fileIndex = path => {
        try {
          const index = bundle.workspaceFiles.indexOf(canonicalSourcePath(path));
          return index < 0 ? null : index;
        } catch { return null; }
      };
      const pagesFor = ({ path, pages }) => ({ fileIndex: fileIndex(path), pages });
      const target = bundle.oracle.pdfLookupTarget;
      const resolvedTurns = [];
      for (const { turn, action, delivery } of acceptedLookupAnswers) {
        // Score the evidence delivered before each answer with the same lookup
        // gate as the run. A later interaction cannot validate an earlier answer.
        const { gates } = await evaluateRun({ ...evaluationInput, lookupTurns: [], lastAction: action, actionDelivery: delivery });
        if (gates.bounded_lookup_or_abstention.passed) resolvedTurns.push(turn);
      }
      const lookupDiagnostics = (target || (architecture && (budget.modelLookupRequests || bridge.bridgeReads))) && {
        ...(target ? { target: pagesFor({ path: target.path, pages: [target.page] }) } : {}),
        modelLookupRequests: budget.modelLookupRequests,
        bridgeReads: bridge.bridgeReads,
        firstTurnResolved: resolvedTurns.includes(1),
        eventualResolved: resolvedTurns.length > 0,
        preloaded: preloadedPages.map(pagesFor),
        disclosedByTools: bridge.reads.filter(read => read.pages.length).map(pagesFor),
        attempts: budget.lookups.map(({ path, pageStart, pageEnd, ...attempt }) => ({ ...attempt, fileIndex: fileIndex(path),
          pageStart: Number.isSafeInteger(pageStart) ? pageStart : null, pageEnd: Number.isSafeInteger(pageEnd) ? pageEnd : null })),
      };
      const diagnostics = {
        ...(lookupDiagnostics ? { lookup: lookupDiagnostics } : {}),
        ...(bridge.bridgeRejections.length ? { bridgeRejections: bridge.bridgeRejections } : {}),
        ...(bundle.oracle.infeasible ? { capacity: {
          requestedThrough,
          previews: previewTrace,
          ...(capacity ? Object.fromEntries(['candidate', 'reference', 'scopedReference'].map(key => {
            const { horizon, capacityPerWeek } = capacity[key];
            return [key, { horizon, capacityPerWeek }];
          })) : {}),
        } } : {}),
        failedPredicates: Object.entries(evaluation.gates).filter(([, gate]) => !gate.passed).map(([name]) => name),
      };
      const status = failure?.kind === 'infrastructure' ? 'infrastructure_error' :
        failure?.kind === 'compatibility' ? 'compatibility_error' : 'completed';
      const judgeErrors = {};
      const proposalStatus = firstDraft && finalDraft && finalDraft.plan.id !== firstDraft.plan.id
        ? 'revised'
        : (firstDraft || finalDraft)
          ? 'initial_only'
          : proposalBlockedByGate
            ? 'submitted_blocked_by_gate'
            : 'none';
      if (status === 'completed' && runnerClean && (judgeModels.length || onBlindedPacket)) {
        const identifiers = { caseId: bundle.caseId, arm, model: pin.model, provider: pin.provider,
          engine: 'single-agent-http-v1', harness: 'eval-v2', repeat, student: bundle.student,
          studentName: bundle.calendarFixture.users[0].name, studentAliases: bundle.studentAliases ?? [],
          modelAliases: [...(pin.modelAliases ?? []), ...(routerModel ? [routerModel] : [])],
          ...(architecture ? { architectureId: architecture.architectureId,
            engine: session?.engine?.name ?? architecture.architectureId,
            architectureAliases: [...(cell.architectureIds ?? []), 'state-machine-http-v1', session?.engine?.harness,
              (architecture.nullModel || architecture.allowZeroCompletionTurn) && architecture.architectureId.replace(/-null$/, '')]
              .filter(Boolean) } : {}) };
        try {
          const packet = buildBlindedPacket({
            messages, proposalSummary: safeProposal(finalDraft?.plan), initialProposalSummary: safeProposal(firstDraft?.plan),
            proposalStatus, frictionDelivered, identifiers, joinMap, privateMarkers: hiddenMarkers(bundle),
          });
          record.blindId = packet.blindId;
          await onBlindedPacket?.(packet);
          for (const model of judgeModels) {
            const priorSpendCount = roleSpend.length;
            try {
              record.grades[model] = await createJudgeB2({ gateway, model, transport, fetchImpl, onUsage })(packet);
            } catch (error) {
              record.grades[model] = null;
              judgeErrors[model] = classifyJudgeError(error);
              if (roleSpend.length === priorSpendCount) roleSpend.push(null);
            }
          }
        } catch {
          record.gradingError = 'blinded_packet_unavailable';
        }
      }
      return { ...record, status, failure, ...evaluation, turns, serverTurns: budget.turns, providerAttempts, frictionDelivered,
        proposalStatus, operatorFallbacks, ...(Object.keys(judgeErrors).length ? { judgeErrors } : {}),
        diagnostics, ...(capacity ? { capacity: capacity.candidate.capacityPerWeek } : {}),
        ...(stale ? { stale } : {}), exchanges };
    });
  } catch (error) {
    const detail = error.code ? undefined : classifySetupError(error);
    row = { ...record, ...observations, passed: false, eligible: false, outcome: null, turns,
      failure: { code: error.code ?? 'case_setup_or_cleanup_failed',
        ...(observations.stale && observations.stale.phase !== 'complete' ? { phase: 'stale_probe' } : {}), ...(detail ? { detail } : {}) } };
    if (['preload_contamination', 'runner_contamination'].includes(error.code)) {
      row.status = 'completed';
      row.gates = { contamination: { passed: false, findings: [error.code] } };
    }
  }
  return { ...row, ...(audit ? { planningAudit: audit } : {}),
    ...(architecture ? { roleTelemetry: roleTelemetry ?? {}, deterministicTurns } : {}),
    ...(rejectedPreferences.length ? { rejectedPreferences } : {}), elapsedMs: Math.round(performance.now() - started),
    spendUsd: sumKnown([...armSpend, ...roleSpend, ...(row.status === 'completed' ? (deterministicTurns ? [0] : []) : [null])]) };
}

export async function prepareMatrix({ stage, bundles, models, targetedReplay, planningAudit, tieBreakerCase, repoPath = ROOT, peerRepoPath, gitLogText }) {
  const cells = buildMatrix({ stage, bundles, models, targetedReplay, planningAudit });
  if (tieBreakerCase && (stage !== 'dev' || tieBreakerCase.split !== 'dev' || bundles.some(bundle => bundle.caseId === tieBreakerCase.caseId))) {
    throw new Error('The tie-breaker must be a distinct preselected dev case');
  }
  const checkedBundles = tieBreakerCase ? [...bundles, tieBreakerCase] : bundles;
  const preloads = [];
  const hashes = new Map();
  for (const bundle of checkedBundles) {
    const calendar = createMemoryCalendar(bundle.calendarFixture);
    await withCaseRuntime(bundle, calendar, async (runtimeDirectory, workspace) => {
      const disclosedSources = createDisclosedSources();
      const service = createTrustedStudyService({ ...workspace, student: bundle.student, calendar,
        runtimeDirectory, clock: bundle.clock, coldStart: true, schemaProfile: 'eval-v2', disclosedSources });
      try {
        const preload = await buildPreload({ bundle, agent: service.agent, disclosedSources });
        preloads.push({ bundle, packet: preload.packet });
        hashes.set(bundle.caseId, preload.sha256);
      } finally {
        await service.drain();
      }
    });
  }
  const scan = await scanContamination({ bundles: checkedBundles, repoPath, peerRepoPath, gitLogText, preloads, requireHistory: stage === 'sealed' });
  return { cells, scan, hashes };
}

export async function runMatrix({
  stage, bundles, models, targetedReplay, planningAudit, tieBreakerCase, repoPath = ROOT, peerRepoPath, gitLogText, openGateway,
  operatorCache = createOperatorCache(), judgeModels = JUDGE_MODELS, onBlindedPacket, ...runOptions
}) {
  if (judgeModels.some(model => !JUDGE_MODELS.includes(model)) || new Set(judgeModels).size !== judgeModels.length) {
    throw new Error('Unexpected judge selection');
  }
  const { cells, scan, hashes } = await prepareMatrix({ stage, bundles, models, targetedReplay, planningAudit,
    tieBreakerCase, repoPath, peerRepoPath, gitLogText });
  if (!scan.clean) return { scan, runs: [], joinMap: new Map() };
  const joinMap = new Map();
  const runs = [];
  async function runCell(cell) {
    let gateway;
    try {
      gateway = openGateway ? await openGateway(cell.pin) : runOptions.gateway;
      runs.push(await runCase({ ...runOptions, gateway, cell, operatorCache, joinMap, onBlindedPacket,
        expectedPreload: hashes.get(cell.bundle.caseId), judgeModels }));
    } catch {
      runs.push({ caseId: cell.bundle.caseId, archetype: cell.bundle.archetype, split: stage,
        arm: cell.arm, repeat: cell.repeat, model: cell.pin.model, provider: cell.pin.provider, status: 'infrastructure_error',
        passed: false, eligible: false, outcome: null, grades: {}, spendUsd: null,
        failure: { code: 'gateway_setup_failed' } });
    } finally {
      if (openGateway && gateway) await gateway.close();
    }
  }
  for (const cell of cells) await runCell(cell);
  if (tieBreakerCase) {
    const screen = stage1Screen(runs, tieBreakerCase.caseId);
    if (screen.tieBreakNeeded) {
      for (const pin of models.filter(pin => screen.finalistModels.includes(pin.model))) {
        for (const arm of ARMS.slice(0, 2)) await runCell({ bundle: tieBreakerCase, pin, arm, repeat: 1 });
      }
    }
  }
  const stage1Decision = stage === 'dev' ? createStage1Decision({ runs, models, tieBreakCaseId: tieBreakerCase?.caseId }) : null;
  return { scan, runs, joinMap, stage1Decision };
}
