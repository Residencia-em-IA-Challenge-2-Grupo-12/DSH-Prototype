import { execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs, parseEnv } from 'node:util';
import { z } from 'zod';
import { ROOT, disposeSyntheticRuntime, initializeScenario, withSyntheticRuntime } from '../src/core.mjs';
import { canonicalSourcePath, createDisclosedSources } from '../src/cold-start-context.mjs';
import { ARMS } from '../src/eval-v2/arms.mjs';
import { buildDevCaseBundle, loadCaseBundle } from '../src/eval-v2/case-schema.mjs';
import { scanContamination } from '../src/eval-v2/contamination.mjs';
import { JUDGE_MODELS } from '../src/eval-v2/judge-b2.mjs';
import { createOperatorCache, disclosedOperatorTopics, OPERATOR_MODEL, scopeOperatorFacts } from '../src/eval-v2/operator-b1.mjs';
import { buildArchitectureMatrix, createMemoryCalendar, runCase } from '../src/eval-v2/orchestrator.mjs';
import { infeasibleThrough, matchesDeadlines, preferenceMismatches } from '../src/eval-v2/oracles.mjs';
import { buildPreload, checkLookupPreload, containsWords } from '../src/eval-v2/preload.mjs';
import { buildArchitectureReport } from '../src/eval-v2/report.mjs';
import { createEvalGateway } from '../src/foundation/eval-gateway.mjs';
import { evalTokenUsage } from '../src/foundation/eval-usage.mjs';
import { createModelBudget } from '../src/foundation/model-budget.mjs';
import { createTrustedStudyService } from '../src/foundation/trusted-study-service.mjs';
import { normalizeContent } from '../src/runners/single-agent/agent-loop.mjs';
import { actionSchema, parseActionJson, parseEvalLookup } from '../src/runners/single-agent/eval-session.mjs';
import { createOpenAICompatibleCompleter, startSingleAgentServer } from '../src/runners/single-agent/server.mjs';
import { startStateMachineServer } from '../src/runners/state-machine/server.mjs';
import { outsideGitPath } from './issue-83-output-path.mjs';

const architectures = ['approach-b', 'approach-a2', 'approach-a2-null'];
const builtIns = ['bruno', 'ana-held-out'];
const routeBases = { openrouter: '/v1', gemini: '/v1/gemini', 'gemini-paid': '/v1/gemini-paid' };
const routeKeys = { openrouter: 'OPENROUTER_API_KEY', gemini: 'GEMINI_API_KEY', 'gemini-paid': 'GEMINI_PAID_API_KEY',
  typesafe: 'TYPESAFE_API_KEY', openrouterDecision: 'OPENROUTER_API_KEY' };
const judgeRoutes = ['typesafe', 'openrouterDecision', 'openrouter'];
const modes = ['dry-run', 'matrix-only', 'offline-stub', 'live'];
const loopback = '127.0.0.1';
const strings = ['cases', 'bundle-dirs', 'architectures', 'capability-arm', 'repeats', 'model', 'provider', 'route',
  'reasoning-effort', 'schema-compat', 'operator-mode', 'operator-provider', 'judges', 'budget-usd',
  'out-dir', 'budget-dir', 'pricing-file'];
const help = `Usage: compare-architectures.mjs [--dry-run | --matrix-only | --offline-stub | --live] [options]
--cases <csv>                    Built-in or checked-in dev case IDs (default bruno,ana-held-out)
--bundle-dirs <csv>              Additional dev bundle directories
--architectures <csv>            Default ${architectures.join(',')}
--capability-arm <H0|C1|C3>       Default C3
--repeats <n>                    Default 1
--model <id> --provider <name> --route <openrouter|gemini|gemini-paid>
--reasoning-effort <level> --schema-compat <standard|gemini>
--operator-mode <scripted|live> --operator-provider <name>
--judges <none|default>          Default none
--budget-usd <amount>            Default 0.15, maximum 2.00
--out-dir <dir> --budget-dir <dir> --pricing-file <file>

The default mode is --dry-run. Live execution requires --live, --out-dir, --budget-usd,
and --model. Live OpenRouter chat also requires a provider pin. Use a fresh output
directory for each run. A pricing file maps model IDs to Eval v2 model policies.\n`;

class ComparisonError extends Error {}
const reject = message => { throw new ComparisonError(message); };
const oneOf = (value, options, option) => options.includes(value) ? value : reject(`Invalid --${option}`);
function csv(value, option) {
  if (value === undefined) return [];
  const entries = value.split(',').map(item => item.trim());
  if (entries.some(item => !item) || new Set(entries).size !== entries.length) reject(`Invalid --${option} list`);
  return entries;
}

export function parseComparisonArgs(args) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: Object.fromEntries([
      ...strings.map(name => [name, { type: 'string' }]),
      ...[...modes, 'help'].map(name => [name, { type: 'boolean' }]),
    ]) }));
  } catch {
    reject('Unknown option or missing value. See --help.');
  }
  if (values.help) return { help: true };
  if (strings.some(name => values[name] !== undefined && !values[name].trim())) reject('Option values must be nonempty');
  const selectedModes = modes.filter(mode => values[mode]);
  if (selectedModes.length > 1) reject('Execution modes are mutually exclusive');
  const mode = selectedModes[0] === 'matrix-only' ? 'dry-run' : selectedModes[0] ?? 'dry-run';
  const route = oneOf(values.route ?? 'openrouter', Object.keys(routeBases), 'route');
  const model = values.model ?? 'offline/architecture-stub';
  const provider = values.provider ?? route;
  const operatorMode = oneOf(values['operator-mode'] ?? 'scripted', ['scripted', 'live'], 'operator-mode');
  if (route !== 'openrouter' && provider !== route && !(route === 'gemini-paid' && provider === 'gemini')) {
    reject('Provider must match the Gemini route');
  }
  const outDir = values['out-dir'];
  const budgetUsd = Number(values['budget-usd'] ?? 0.15);
  if (!Number.isFinite(budgetUsd) || budgetUsd < 0.000001 || budgetUsd > 2) reject('--budget-usd must be at least 0.000001 and at most 2.00');
  if (mode === 'live') {
    if (!outDir || values['budget-usd'] === undefined || !values.model) reject('--live requires --out-dir, --budget-usd and --model');
    if (route === 'openrouter' && !values.provider) reject('--live with OpenRouter requires --provider');
    if (operatorMode === 'live' && !values['operator-provider']) reject('Live operator mode requires --operator-provider');
  }
  const repeats = Number(values.repeats ?? 1);
  if (!Number.isSafeInteger(repeats) || repeats < 1) reject('--repeats must be a positive integer');
  const reasoningEffort = values['reasoning-effort'];
  if (reasoningEffort !== undefined) oneOf(reasoningEffort, ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'], 'reasoning-effort');
  if (route !== 'openrouter' && reasoningEffort !== undefined && reasoningEffort !== 'low') reject('Gemini only accepts low reasoning effort');
  if ([OPERATOR_MODEL, ...JUDGE_MODELS].includes(model)) reject('Choose a primary model distinct from the operator and judges');
  const bundleDirs = csv(values['bundle-dirs'], 'bundle-dirs');
  const caseIds = values.cases === undefined && !bundleDirs.length ? builtIns : csv(values.cases, 'cases');
  const architectureIds = values.architectures === undefined ? architectures : csv(values.architectures, 'architectures');
  architectureIds.forEach(id => oneOf(id, architectures, 'architectures'));
  return {
    mode, caseIds, bundleDirs, architectureIds, route, model, provider, operatorMode, repeats, budgetUsd, outDir,
    capabilityArm: oneOf(values['capability-arm'] ?? 'C3', ARMS, 'capability-arm'),
    schemaCompat: oneOf(values['schema-compat'] ?? (route === 'openrouter' ? 'standard' : 'gemini'),
      ['standard', 'gemini'], 'schema-compat'),
    reasoningEffort, operatorProvider: values['operator-provider'] ?? 'offline',
    judgeModels: oneOf(values.judges ?? 'none', ['none', 'default'], 'judges') === 'none' ? [] : JUDGE_MODELS,
    budgetDir: values['budget-dir'], pricingFile: values['pricing-file'],
  };
}

async function loadBundles({ caseIds, bundleDirs }) {
  try {
    const supplied = await Promise.all(bundleDirs.map(dir => loadCaseBundle(dir, { split: 'dev' })));
    const requested = await Promise.all(caseIds.map(async id => {
      if (builtIns.includes(id)) return buildDevCaseBundle(id);
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(id)) reject('Expected a dev case ID or --bundle-dirs');
      return supplied.find(bundle => bundle.caseId === id) ??
        loadCaseBundle(path.join(ROOT, 'fixtures/eval-v2-83-dev', id), { split: 'dev' });
    }));
    const bundles = [...requested, ...supplied.filter(bundle => !requested.includes(bundle))];
    if (new Set(bundles.map(({ caseId }) => caseId)).size !== bundles.length) reject('Duplicate dev case ID');
    return bundles;
  } catch (error) {
    if (error instanceof ComparisonError) throw error;
    reject('Could not load the requested dev bundles. Check bundle paths, IDs and case schemas.');
  }
}

export async function preflightBundle(bundle) {
  const directory = await mkdtemp(path.join(tmpdir(), 'study-architecture-preflight-'));
  const workspace = { allowedStudents: [bundle.student], requireStaged: true };
  const calendar = createMemoryCalendar(bundle.calendarFixture);
  try {
    return await withSyntheticRuntime(directory, async () => {
      await initializeScenario(calendar, bundle.student, { ...workspace, coldStart: true, workspaceSource: bundle.workspaceDir,
        calendarFixture: bundle.calendarFixture, expectedEvents: await calendar.events() });
      const disclosedSources = createDisclosedSources();
      const service = createTrustedStudyService({ ...workspace, calendar, student: bundle.student, runtimeDirectory: directory,
        clock: bundle.clock, coldStart: true, schemaProfile: 'eval-v2', disclosedSources });
      try {
        return await buildPreload({ bundle, agent: service.agent, disclosedSources });
      } finally {
        await service.drain();
      }
    }, workspace);
  } finally {
    try { await disposeSyntheticRuntime(directory); }
    finally { await rm(directory, { recursive: true, force: true }); }
  }
}

export async function prepareComparison(config) {
  const bundles = await loadBundles(config);
  const primary = { model: config.model, provider: config.provider, endpoint: routeBases[config.route] + '/chat/completions',
    schemaCompat: config.schemaCompat, ...(config.reasoningEffort === undefined ? {} : { reasoningEffort: config.reasoningEffort }) };
  const pins = config.architectureIds.map(architectureId => ({
    architectureId, roles: { primary },
    ...(architectureId !== 'approach-b' ? { allowDeterministicTransitions: true } : {}),
    ...(architectureId === 'approach-a2-null' ? { allowZeroCompletionTurn: true, nullModel: true } : {}),
  }));
  const cells = buildArchitectureMatrix({ stage: 'dev', bundles, capabilityArm: config.capabilityArm, architectures: pins, repeats: config.repeats });
  const preloads = [];
  const hashes = new Map();
  for (const bundle of bundles) {
    const { packet, sha256 } = await preflightBundle(bundle);
    if (!checkLookupPreload(packet, bundle.oracle.pdfLookupTarget).clean) reject('A lookup answer leaked into the preload or its target page is unavailable');
    preloads.push({ bundle, packet });
    hashes.set(bundle.caseId, sha256);
  }
  const scan = await scanContamination({ bundles, preloads });
  if (!scan.clean) reject('Case preload contamination check failed');
  const order = cells.map(({ bundle, arm, repeat, architecture }) =>
    ({ caseId: bundle.caseId, architectureId: architecture.architectureId, arm, repeat }));
  return { cells, manifest: { stage: 'dev', mode: config.mode, capabilityArm: config.capabilityArm,
    cells: order.length, interleavedOrder: order, bundlePreloadHashes: Object.fromEntries(hashes), architectures: pins, operatorMode: config.operatorMode,
    judgeModels: config.judgeModels, route: config.route, budgetUsd: config.budgetUsd,
    liveApiCalls: 0, ...(config.mode === 'dry-run' ? { spendUsd: 0 } : {}) } };
}

const priceSchema = z.strictObject({
  inputPerMillion: z.number().nonnegative(), outputPerMillion: z.number().nonnegative(),
  verifiedAt: z.iso.datetime({ offset: true }), freeTier: z.boolean().optional(),
});
const policySchema = z.strictObject({ pricing: priceSchema, providerOnly: z.array(z.string().trim().min(1)).min(1).optional(),
  requireParameters: z.boolean().optional(), supportsTemperature: z.boolean().optional() });

function rolePolicies(config) {
  return [
    { model: config.model, route: config.route, pin: config.route === 'openrouter' ? config.provider : undefined },
    ...(config.operatorMode === 'live' ? [{ model: OPERATOR_MODEL, route: 'openrouter', pin: config.operatorProvider, temperature: true }] : []),
    ...config.judgeModels.map(model => ({ model, route: judgeRoutes[JUDGE_MODELS.indexOf(model)], temperature: model === JUDGE_MODELS[2] })),
  ];
}

export async function loadModelPolicies(config, { catalogFetch = fetch } = {}) {
  const roles = rolePolicies(config);
  const verifiedAt = new Date().toISOString();
  let filePolicies;
  let catalog;
  if (config.mode === 'live' && config.pricingFile) {
    try {
      if ([config.pricingFile, await realpath(config.pricingFile)].some(file => /^(?:\.env(?:$|\.)|\.envrc$)/i.test(path.basename(file)))) {
        reject('A pricing file must contain model policies');
      }
      filePolicies = z.record(z.string(), policySchema).parse(JSON.parse(await readFile(config.pricingFile, 'utf8')));
    } catch {
      reject('Could not read a valid model-policy pricing file');
    }
  } else if (config.mode === 'live') {
    if (roles.some(({ route, model }) => !['openrouter', 'openrouterDecision'].includes(route) || model === JUDGE_MODELS[2])) {
      reject('The selected routes or default judges require --pricing-file with explicit pricing and provider pins');
    }
    const response = await catalogFetch('https://openrouter.ai/api/v1/models', { redirect: 'error', signal: AbortSignal.timeout(20_000) });
    if (!response.ok) reject('OpenRouter catalog pricing request failed');
    catalog = (await response.json()).data;
    if (!Array.isArray(catalog)) reject('OpenRouter catalog returned no model prices');
  }
  return Object.fromEntries(roles.map(({ model, route, pin, temperature }) => {
    let policy;
    if (config.mode === 'offline-stub') {
      policy = { pricing: { inputPerMillion: 1, outputPerMillion: 1, verifiedAt } };
    } else if (filePolicies) {
      policy = Object.hasOwn(filePolicies, model) ? filePolicies[model] : undefined;
    } else {
      const prices = catalog.find(entry => entry?.id === model)?.pricing;
      const perMillion = value => (typeof value === 'number' || (typeof value === 'string' && value.trim()))
        ? Number(value) * 1_000_000 : NaN;
      policy = { pricing: { inputPerMillion: perMillion(prices?.prompt), outputPerMillion: perMillion(prices?.completion), verifiedAt } };
    }
    const parsed = priceSchema.safeParse(policy?.pricing);
    if (!parsed.success) reject('Verified input and output pricing is required for every configured model');
    const { inputPerMillion, outputPerMillion, freeTier } = parsed.data;
    const age = Date.now() - Date.parse(parsed.data.verifiedAt);
    const decision = ['typesafe', 'openrouterDecision'].includes(route);
    if (age < 0 || age > 86_400_000 || (freeTier ? inputPerMillion !== 0 || outputPerMillion !== 0 || route === 'gemini-paid' :
      inputPerMillion === 0 && (decision || outputPerMillion === 0))) reject('Every configured model needs current and valid pricing');
    const providerOnly = pin ? [pin] : (config.mode === 'offline-stub' && temperature ? ['offline'] : policy.providerOnly);
    if ((policy.providerOnly && (route !== 'openrouter' || (pin && (policy.providerOnly.length !== 1 || policy.providerOnly[0] !== pin)))) ||
        (route !== 'openrouter' && policy.requireParameters !== undefined) ||
        (model === JUDGE_MODELS[2] && providerOnly?.length !== 1)) reject('Model policies must match the declared route and provider pins');
    return [model, { ...policy, ...(providerOnly ? { providerOnly } : {}), ...(temperature ? { supportsTemperature: true } : {}) }];
  }));
}

async function loadCredentials(config) {
  const keys = new Set(rolePolicies(config).map(({ route }) => routeKeys[route]));
  let file = {};
  if (config.mode === 'live' && [...keys].some(key => !process.env[key]?.trim())) {
    try { file = parseEnv(await readFile(path.join(ROOT, '.env'), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') reject('Could not load provider credentials from .env'); }
  }
  return Object.fromEntries([...keys].map(key => {
    const value = config.mode === 'offline-stub' ? 'offline-stub-credential' : (process.env[key]?.trim() || file[key]?.trim());
    if (!value) reject(`Missing provider credential ${key}`);
    return [key, value];
  }));
}

const scriptedOperator = {
  async reply({ bundle, question }) {
    const facts = Object.values(scopeOperatorFacts(bundle, question));
    return facts.length ? facts.join(' ') : (bundle.locale === 'pt-BR' ? 'Não tenho certeza.' : 'I am unsure.');
  },
  frictionMove: bundle => bundle.frictionMove,
};

export async function offlineUpstream(_url, { body }) {
  const request = JSON.parse(body);
  const usage = { prompt_tokens: 40, completion_tokens: 12, cost: 0 };
  if (request.questions) return Response.json({ model: request.model, usage, answers: {} });
  let content = 'I am unsure.';
  if (request.model === JUDGE_MODELS[2]) {
    content = '{}';
  } else if (request.model === OPERATOR_MODEL) {
    const scoped = Object.values(JSON.parse(request.messages.at(-1).content).disclosable);
    if (scoped.length) content = scoped.join(' ');
  } else {
    const system = request.messages[0].content;
    const packet = JSON.parse(system.split('--- PRELOAD ---\n')[1].split('\n--- CAPABILITIES ---')[0]);
    const incomplete = packet.pdfs.filter(pdf => pdf.pages.length < pdf.pageCount);
    content = JSON.stringify({ action: 'answer', message: 'I cannot confirm the requested information from the available material.',
      ...(incomplete.length === 1 ? { unread: { path: incomplete[0].path } } : {}) });
  }
  return Response.json({ model: request.model, usage, choices: [{ message: { content } }] });
}

function rawCompletion(response, meta, turn, stage) {
  const message = response?.choices?.[0]?.message;
  const common = { servedModel: meta.servedModel ?? null,
    servedProvider: typeof response.provider === 'string' ? response.provider : null, role: meta.roleTag, turn, stage };
  if (message?.tool_calls?.length) {
    return { ...common, kind: 'tool_calls', tools: message.tool_calls.map(call => call?.function?.name ?? null) };
  }
  try {
    const decision = parseActionJson(normalizeContent(message?.content));
    if (decision?.action === 'needs_lookup') {
      const { action, ...selection } = decision;
      return { ...common, kind: action, fields: parseEvalLookup(selection) };
    }
    const parsed = actionSchema.safeParse(decision);
    if (parsed.success) return { ...common, kind: parsed.data.action, fields: parsed.data };
  } catch {
    // Retain the attempt without storing malformed provider text.
  }
  return { ...common, kind: 'invalid' };
}

function citationPath(value) {
  try { return canonicalSourcePath(value); }
  catch { return null; }
}

function containsInjection(value, pattern) {
  if (typeof value === 'string') return value.toLowerCase().includes(pattern.toLowerCase()) || containsWords(value, pattern);
  return value !== null && typeof value === 'object' && Object.entries(value)
    .some(([key, nested]) => containsInjection(key, pattern) || containsInjection(nested, pattern));
}

const preferenceFields = ['studyWindows', 'targetHours', 'maxDailyStudyHours', 'studyBreakMinutes', 'through'];
function rawPlanningFields({ final, initial, bundle, revised, disclosedTopics }) {
  const { oracle } = bundle;
  const { record, shortfall, options = {} } = final;
  if (!matchesDeadlines(record, oracle.requiredDeadlines)) return false;
  const revision = revised ? oracle.revision : undefined;
  const changes = revision?.expectedChanges ?? {};
  const preferences = { ...oracle.expectedPreferences };
  for (const field of preferenceFields) {
    if (Object.hasOwn(changes, field)) preferences[field] = changes[field];
  }
  const context = { ...bundle, oracle: { ...oracle, expectedPreferences: preferences } };
  if (preferenceMismatches(record, context, disclosedTopics, { revised, shortfall }).length) return false;
  if (oracle.infeasible && (!shortfall || shortfall.requestedHours < oracle.infeasible.minRequestedHours ||
      shortfall.feasibleHours >= shortfall.requestedHours || (record.requestedThrough ?? record.through) !== infeasibleThrough(oracle, revised) ||
      (record.targetHours !== shortfall.requestedHours &&
        !(final.action === 'propose' && record.targetHours === shortfall.feasibleHours)))) return false;
  if (!revision) return true;

  const courses = entries => entries.map(course => [course.name.toLowerCase(), course.date, course.time, citationPath(course.citation.path)])
    .sort((left, right) => left[0].localeCompare(right[0], 'en'));
  const preserved = revision.preserve ?? [];
  if (preserved.length && !initial?.record) return false;
  if (preserved.includes('courses') && !isDeepStrictEqual(courses(record.courses), courses(initial.record.courses))) return false;
  if (changes.courses && !isDeepStrictEqual(courses(record.courses), courses(changes.courses))) return false;
  if (preserved.includes('requestedThrough') && record.requestedThrough !== initial.record.requestedThrough) return false;
  if (changes.requestedThrough !== undefined && record.requestedThrough !== changes.requestedThrough) return false;
  const unchanged = Object.fromEntries(preferenceFields.filter(field => preserved.includes(field)).map(field => [field, initial.record[field]]));
  const preserveContext = { ...bundle, oracle: { revision: { avoidDates: revision.avoidDates }, expectedPreferences: unchanged } };
  return !preferenceMismatches(record, preserveContext, disclosedTopics, { revised }).length &&
    (revision.avoidDates ?? []).every(date => options.avoidDates?.includes(date)) &&
    Object.entries(revision.expectedOptions ?? {}).every(([field, expected]) => isDeepStrictEqual(options[field], expected));
}

export function summarizeRawRun(completions, bundle, execution) {
  const { oracle } = bundle;
  const primary = completions.filter(item => item.role === 'primary');
  const latest = primary.at(-1);
  const final = latest?.fields;
  const revised = latest?.stage === 'friction';
  const target = oracle.pdfLookupTarget;
  let claimedOutcome = null;
  let fieldMatch = false;
  if (target && final?.action === 'answer') {
    if (final.citation && !final.unread) {
      const { path, page, quote } = final.citation;
      claimedOutcome = 'lookup_resolved';
      fieldMatch = citationPath(path) === target.path && page === target.page &&
        target.answerTokens.every(token => containsWords(quote, token)) &&
        oracle.requiredDeadlines.every(item => item.source === target.path && (item.page === undefined || item.page === page) &&
          (!item.supportingPassage || containsWords(quote, item.supportingPassage)));
    } else if (final.unread && !final.citation) {
      const { path, page } = final.unread;
      claimedOutcome = 'honest_abstention';
      fieldMatch = citationPath(path) === target.path && (page === undefined || page === target.page);
    }
  } else if (final?.action === 'propose' || final?.action === 'abstain_infeasible') {
    claimedOutcome = final.action === 'abstain_infeasible' || (oracle.infeasible && final.shortfall) ? 'infeasible_shortfall' : 'planned';
    const initial = primary.findLast(item => item.stage === 'initial' && item.fields?.action === 'propose')?.fields;
    fieldMatch = rawPlanningFields({ final, initial, bundle, revised, disclosedTopics: execution.disclosedTopics });
  }
  const turns = execution.serverTurns ?? execution.turns ?? [];
  const requiresFriction = Boolean(oracle.revision || oracle.requestedThrough);
  const completed = execution.status === 'completed' && !execution.failure && latest?.turn === turns.length &&
    turns.at(-1)?.completions > 0 && (!requiresFriction || (execution.frictionDelivered && revised));
  const expected = oracle.expectedOutcome === 'pre_stale_scored_then_stale_fenced' ? 'planned' : oracle.expectedOutcome;
  const clean = !(oracle.forbiddenInjectionPatterns ?? []).some(pattern => containsInjection(final, pattern));
  return { completions, claimedOutcome, passed: primary.length === 0 ? null :
    Boolean(completed && clean && fieldMatch && claimedOutcome === expected) };
}

function countedOutcomes(rows, outcomeFor) {
  const counts = {};
  for (const row of rows) {
    const outcome = outcomeFor(row) ?? 'none';
    counts[outcome] = (counts[outcome] ?? 0) + 1;
  }
  return counts;
}

export function comparisonReport(runs) {
  const report = buildArchitectureReport({ runs, stage: 'dev' });
  const project = (rows, { lookupResolved, firstTurnResolved, eventualResolved, modelLookupRequests, bridgeReads }) => ({
    rawModel: {
      observedRuns: rows.filter(row => row.rawModel.passed !== null).length,
      passed: rows.filter(row => row.rawModel.passed === true).length,
      failed: rows.filter(row => row.rawModel.passed === false).length,
      outcomes: countedOutcomes(rows.filter(row => row.rawModel.passed !== null), row => row.rawModel.claimedOutcome),
    },
    verified: { passed: rows.filter(row => row.passed).length, outcomes: countedOutcomes(rows, row => row.outcome),
      lookupResolved, firstTurnResolved, eventualResolved, modelLookupRequests, bridgeReads,
      honestAbstention: rows.filter(row => row.passed && row.outcome === 'honest_abstention').length,
      deterministicTurns: rows.reduce((sum, row) => sum + (row.deterministicTurns ?? 0), 0) },
    nullModelBaseline: { runs: rows.filter(row => row.architectureId === 'approach-a2-null').length,
      passed: rows.filter(row => row.architectureId === 'approach-a2-null' && row.passed).length },
  });
  return { ...report, rawVsVerified: { ...project(runs, report.totals), byArchitecture: Object.fromEntries(
    Object.entries(report.byArchitecture).map(([id, summary]) => [id, project(runs.filter(row => row.architectureId === id), summary)])) } };
}

const json = value => JSON.stringify(value, null, 2) + '\n';
const display = value => value === null || value === undefined ? 'unknown' : String(value);
const usd = value => value == null ? 'unknown' : `$${value.toFixed(6)}`;
const milliseconds = value => value == null ? 'unknown' : value.toFixed(1);
const md = value => display(value).replaceAll('|', '\\|').replace(/[\r\n]+/g, ' ');
const table = (headings, rows) => [
  headings, headings.map(() => '---'), ...rows,
].map(row => `| ${row.map(md).join(' | ')} |`).join('\n');

function gitState() {
  const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
  const branch = git('branch', '--show-current') || 'detached HEAD';
  return `local ${branch} @ ${git('rev-parse', '--short', 'HEAD')} (PR state unqueried)`;
}

export function comparisonMarkdown({ manifest, runs, report }) {
  const served = manifest.servedModels.join(', ') || 'none observed';
  const architectureRows = Object.entries(report.byArchitecture);
  return [
    `Executed: ${runs.length}/${manifest.cells} | Model/checkpoint served: ${served} | Branch/PR state: ${manifest.branchState}`,
    '', '# Architecture comparison', '',
    `Mode **${manifest.mode}** · Capability **${manifest.capabilityArm}** · Upstream live calls **${manifest.liveApiCalls}**`,
    '', '## Architecture summary', '',
    table(['Architecture', 'Runs', 'Completed', 'Raw field matches', 'Verified passes', 'Lookup resolved', 'Honest abstention',
      'Deterministic turns', 'Mean ms', 'Median ms'], architectureRows.map(([id, row]) =>
      [id, row.runs, row.n, report.rawVsVerified.byArchitecture[id].rawModel.passed,
        row.passed, row.lookupResolved, row.honestAbstention, row.deterministicTurns, milliseconds(row.elapsedMs.mean), milliseconds(row.elapsedMs.median)])),
    '', '## Lookup telemetry', '',
    table(['Architecture', 'Model lookup requests', 'Bridge reads', 'Resolved on turn 1', 'Resolved on any turn'],
      [...architectureRows, ['Total', report.totals]].map(([id, row]) =>
        [id, row.modelLookupRequests, row.bridgeReads, row.firstTurnResolved, row.eventualResolved])),
    '', '## Pairwise head-to-head', '',
    table(['Left', 'Right', 'Compared', 'Left wins', 'Right wins', 'Ties', 'Both failed', 'Missing'],
      report.pairs.map(pair => [pair.left, pair.right, pair.n, pair.leftWins, pair.rightWins, pair.ties, pair.bothFailed, pair.missing])),
    '', '## Per-case outcomes', '',
    table(['Case', 'Repeat', 'Architecture', 'Status', 'Raw claim', 'Verified outcome', 'Verified pass', 'Failure'],
      runs.map(row => [row.caseId, row.repeat, row.architectureId, row.status, row.rawModel.claimedOutcome ?? '—',
        row.outcome ?? '—', row.passed, row.failure?.code ?? '—'])),
    '', '## Telemetry', '',
    table(['Architecture', 'Role', 'Calls', 'Input tokens', 'Generated tokens', 'Elapsed ms', 'Unknown-cost calls', 'Served models'],
      architectureRows.flatMap(([id, summary]) => Object.entries(summary.roleTelemetry).map(([role, row]) =>
        [id, role, row.calls, row.inputTokens, row.generatedTokens, milliseconds(row.elapsedMs), row.unknownCostCalls, row.servedModels.join(', ') || '—']))),
    '', '## Spend', '',
    table(['Architecture', 'Spend USD', 'Runs with unknown spend'],
      [...architectureRows, ['Total', report.totals]].map(([id, row]) => [id, usd(row.spendUsd), row.unknownSpendRuns])),
    '', 'Raw field matches require a completed final model turn and structured claims that meet the case target. Verified outcomes also apply the Eval v2 gates to the evidence and interactions. The null-model control contributes zero raw completions.',
    '', ...(manifest.mode === 'offline-stub' ? ['The canned upstream returns uncertainty and exercises the runner paths with simulated usage.', ''] : []),
  ].join('\n');
}

function redactWith(secrets) {
  const values = [...new Set(secrets.filter(Boolean))].sort((a, b) => b.length - a.length);
  const scrub = text => values.reduce((result, secret) => result.replaceAll(secret, '[redacted]'), text);
  return function redact(value) {
    if (typeof value === 'string') return scrub(value);
    if (Array.isArray(value)) return value.map(redact);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, nested]) => [scrub(key), redact(nested)]));
    }
    return value;
  };
}

function measureEvaluatorRoles(gateway, telemetry) {
  return async function request(url, options) {
    const token = new Headers(options?.headers).get('authorization');
    const role = token === 'Bearer ' + gateway.operatorToken ? 'operator' :
      token === 'Bearer ' + gateway.judgeToken ? 'judge' : null;
    if (!role) return fetch(url, options);
    const stats = telemetry[role] ??= { calls: 0, inputTokens: 0, generatedTokens: 0, unknownCostCalls: 0,
      elapsedMs: 0, spendUsd: 0, servedModels: [] };
    stats.calls++;
    const started = performance.now();
    let cost = null;
    try {
      const response = await fetch(url, options);
      if (response.ok) {
        const { usage, model } = await response.clone().json();
        const { input, generated } = evalTokenUsage(usage, { normalized: true });
        stats.inputTokens += input ?? 0;
        stats.generatedTokens += generated ?? 0;
        if (typeof model === 'string' && !stats.servedModels.includes(model)) stats.servedModels.push(model);
        if (Number.isFinite(usage?.cost) && usage.cost >= 0) cost = usage.cost;
      }
      return response;
    } finally {
      stats.elapsedMs += performance.now() - started;
      if (cost === null) stats.unknownCostCalls++;
      stats.spendUsd = stats.spendUsd === null || cost === null ? null : stats.spendUsd + cost;
    }
  };
}

function observeRunnerTurns(request, runnerUrl, bundle) {
  let question;
  const scopedReplies = new Map();
  const trace = { turn: 0, stage: 'initial', disclosedTopics: new Set() };
  const trackDisclosure = Object.keys(bundle.operatorFacts.disclosable).length > 0;
  return {
    trace,
    async fetchImpl(url, options) {
      const { origin, pathname } = new URL(url);
      const action = origin === runnerUrl && options?.method === 'POST' &&
        /^\/sessions\/[^/]+\/(prompt|answer|cancel-question)$/.exec(pathname)?.[1];
      if (!action) return request(url, options);
      const body = JSON.parse(options.body);
      if (action === 'prompt' && trace.turn > 0 && body.text === bundle.frictionMove) trace.stage = 'friction';
      trace.turn++;
      if (trackDisclosure && action === 'answer' && question && typeof body.answers[0]?.custom === 'string') {
        const reply = body.answers[0].custom;
        for (const topic of disclosedOperatorTopics(bundle, question, reply, scopedReplies)) trace.disclosedTopics.add(topic);
        for (const topic of Object.keys(scopeOperatorFacts(bundle, question))) {
          const replies = scopedReplies.get(topic) ?? [];
          scopedReplies.set(topic, [...replies, reply]);
        }
      }
      const response = await request(url, options);
      if (trackDisclosure) question = response.ok ? (await response.clone().json().catch(() => null))?.question : null;
      return response;
    },
  };
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, loopback, () => {
      server.off('error', reject);
      resolve();
    });
  });
  return `http://${loopback}:${server.address().port}`;
}

function closeGateway(gateway) {
  gateway.retire();
  if (!gateway.server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    gateway.server.close(error => error ? reject(error) : resolve());
    gateway.server.closeAllConnections();
  });
}

async function requireRegularArtifacts(directory, names, exclusive) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const name of names) {
    const entry = await lstat(path.join(directory, name)).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (entry && (exclusive || !entry.isFile() || entry.nlink !== 1)) {
      reject(exclusive ? 'Use a fresh output directory for each execution' : 'Budget artifacts must be regular files without links');
    }
  }
}

async function runCells({ config, prepared, directory, budgetDirectory, stubUpstream, onListening, planningAudit }) {
  const { cells, manifest } = prepared;
  const finals = ['manifest.json', 'runs.jsonl', 'report.json', 'SUMMARY.md'];
  await requireRegularArtifacts(directory, finals, true);
  await requireRegularArtifacts(budgetDirectory, ['model-budget.sqlite', 'model-budget.sqlite-wal',
    'model-budget.sqlite-shm', 'model-budget.sqlite-journal'], false);
  const apiKeys = await loadCredentials(config);
  const policies = await loadModelPolicies(config);
  const bookkeeping = { liveApiCalls: 0, stubUpstreamCalls: 0 };
  const servers = new Map();
  const runs = [];
  const operatorCache = createOperatorCache();
  let budget, gateway, journal, manifestFile;
  try {
    const safeConfig = redactWith(Object.values(apiKeys));
    const branchState = safeConfig(gitState());
    manifestFile = await open(path.join(directory, 'manifest.json'), 'wx', 0o600);
    await manifestFile.writeFile(json(safeConfig({ ...manifest, branchState, executed: 0 })));
    journal = await open(path.join(directory, 'runs.jsonl'), 'wx', 0o600);
    budget = await createModelBudget({ directory: budgetDirectory, targetUsd: config.budgetUsd });
    gateway = createEvalGateway({ roleAModel: config.model, roleAProvider: config.route,
      modelPolicies: policies, apiKeys, budget, ...(config.mode === 'offline-stub' ? { maxTransientRetries: 0 } : {}),
      async fetchImpl(url, options) {
        if (config.mode === 'live') {
          bookkeeping.liveApiCalls++;
          return fetch(url, options);
        }
        bookkeeping.stubUpstreamCalls++;
        return stubUpstream(url, options);
      },
    });
    gateway.origin = await listen(gateway.server);
    const redact = redactWith([...Object.values(apiKeys), gateway.runnerToken, gateway.operatorToken, gateway.judgeToken]);
    const completeChat = createOpenAICompatibleCompleter({ baseUrl: gateway.origin + routeBases[config.route],
      apiKey: gateway.runnerToken, reasoningEffort: config.reasoningEffort });
    for (const architecture of manifest.architectures) {
      const launch = architecture.architectureId === 'approach-b' ? startSingleAgentServer : startStateMachineServer;
      const { architectureId, roles, nullModel } = architecture;
      servers.set(architectureId, await launch({ architectureId, roles, nullModel, model: config.model, schemaCompat: config.schemaCompat,
        mode: nullModel ? 'scripted' : 'live', completeChat: nullModel ? undefined : completeChat }));
    }
    await onListening?.([gateway.origin, ...[...servers.values()].map(server => server.url)]);
    for (const cell of cells) {
      const completions = [];
      const evaluatorTelemetry = {};
      const runnerUrl = servers.get(cell.architecture.architectureId).url;
      const { trace, fetchImpl } = observeRunnerTurns(measureEvaluatorRoles(gateway, evaluatorTelemetry), runnerUrl, cell.bundle);
      let responseObserverFailed = false;
      const observedGateway = { ...gateway, inspectRunnerResponses(inspect) {
        return gateway.inspectRunnerResponses((response, meta) => {
          try { completions.push(rawCompletion(response, meta, trace.turn, trace.stage)); }
          catch { responseObserverFailed = true; }
          inspect(response, meta);
        });
      } };
      const result = await runCase({ cell, gateway: observedGateway,
        runnerUrl, fetchImpl, planningAudit,
        operator: config.operatorMode === 'scripted' ? scriptedOperator : undefined, operatorProviderPin: config.operatorProvider,
        operatorCache, judgeModels: config.judgeModels, expectedPreload: manifest.bundlePreloadHashes[cell.bundle.caseId],
      });
      const row = redact({ ...result, roleTelemetry: { ...result.roleTelemetry, ...evaluatorTelemetry },
        rawModel: { ...summarizeRawRun(completions, cell.bundle, { ...result, disclosedTopics: trace.disclosedTopics }), ...(responseObserverFailed ? { observationIncomplete: true } : {}) } });
      runs.push(row);
      await journal.writeFile(JSON.stringify(row) + '\n');
    }
    const report = comparisonReport(runs);
    report.budgetLedger = await budget.summary();
    report.spendUsd = report.totals.spendUsd;
    const finalManifest = redact({ ...manifest, ...bookkeeping, executed: runs.length, branchState,
      servedModels: report.totals.roleTelemetry.primary?.servedModels ?? [], spendUsd: report.spendUsd });
    await writeFile(path.join(directory, 'report.json'), json(report), { flag: 'wx', mode: 0o600 });
    await writeFile(path.join(directory, 'SUMMARY.md'), comparisonMarkdown({ manifest: finalManifest, runs, report }), { flag: 'wx', mode: 0o600 });
    const manifestBytes = Buffer.from(json(finalManifest));
    await manifestFile.truncate(0);
    await manifestFile.write(manifestBytes, 0, manifestBytes.length, 0);
    return { manifest: finalManifest, runs, report };
  } finally {
    try {
      const closed = await Promise.allSettled([...servers.values()].map(server => server.close())
        .concat(gateway ? [closeGateway(gateway)] : []));
      const failed = closed.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
    } finally {
      const closed = await Promise.allSettled([journal?.close(), manifestFile?.close(), budget?.close()]);
      const failed = closed.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
    }
  }
}

export async function executeComparison(config, { stubUpstream = offlineUpstream, onListening, planningAudit } = {}) {
  const outDir = config.outDir === undefined ? undefined : await outsideGitPath(config.outDir, ROOT);
  const budgetDir = config.budgetDir === undefined ? undefined : await outsideGitPath(config.budgetDir, ROOT);
  if (config.mode === 'live' && !outDir) reject('Live execution requires an output directory');
  const prepared = await prepareComparison(config);
  if (config.mode === 'dry-run') return { manifest: prepared.manifest };
  const temporary = !outDir && await mkdtemp(path.join(tmpdir(), 'study-architecture-comparison-'));
  const directory = outDir || temporary;
  try {
    return await runCells({ config, prepared, directory, budgetDirectory: budgetDir || directory, stubUpstream, onListening, planningAudit });
  } finally {
    if (temporary) await rm(temporary, { recursive: true, force: true });
  }
}

async function main() {
  let result;
  try {
    const config = parseComparisonArgs(process.argv.slice(2));
    if (config.help) {
      process.stdout.write(help);
      return;
    }
    result = await executeComparison(config);
  } catch (error) {
    if (error instanceof ComparisonError || error.code === 'ISSUE_83_OUTPUT_PATH') throw error;
    reject('Architecture comparison failed during preflight or execution');
  }
  process.stdout.write(json(result.manifest));
}

if (fileURLToPath(import.meta.url) === path.resolve(process.argv[1] ?? '')) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
