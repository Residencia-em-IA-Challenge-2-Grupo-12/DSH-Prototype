import { isDeepStrictEqual } from 'node:util';
import {
  actionSchema, completionUsage, EVAL_ARM_LIMITS, EVAL_LIMITS, EVAL_TOOL_METHODS, estimatedInputTokens,
  parseEvalActionResponse, parseEvalLookup,
} from '../runners/single-agent/eval-session.mjs';
import { normalizeContent } from '../runners/single-agent/agent-loop.mjs';

const readOnlyMethods = new Set(['list_synthetic_files', 'list_calendar', 'read_synthetic_file']);
const emptyRole = () => ({ calls: 0, inputTokens: 0, generatedTokens: 0, spendUsd: 0,
  unknownCostCalls: 0, elapsedMs: 0, servedModels: [] });

// The evaluator meters provider traffic and authorizes bridge calls against
// the actual provider response. Runner-reported telemetry is only a cross-check.
export function createArmMeter(arm, { comparisonProfile } = {}) {
  const limits = EVAL_ARM_LIMITS[arm];
  const turns = [];
  const spend = [];
  const lookups = [];
  let violation;
  let unchecked = false;
  let active;
  let allowed = [];
  let advertised = new Set();
  let modelLookupRequests = 0;
  let modelRequestedRead = false;
  let finalAction;
  let pending;
  const roleTelemetry = { primary: emptyRole(), router: emptyRole() };
  const allowedMethods = new Set(comparisonProfile?.allowedMethods);
  const retryCounts = [];
  function reject(code) {
    violation ??= code;
    throw Object.assign(new Error('Evaluator arm budget was violated'), { code });
  }
  function expect(method, args, { directed = false, lookup, preview } = {}) {
    allowed.push({ method, args, directed, lookup, preview });
  }
  function lookupAttempt(args, validation = 'pending_bridge') {
    const entry = { turn: turns.length, completion: active.completions,
      path: args?.path, pageStart: args?.pageStart, pageEnd: args?.pageEnd, validation };
    lookups.push(entry);
    return entry;
  }
  function parse(raw) {
    try { return JSON.parse(raw); }
    catch { return null; }
  }
  function expectAction(value) {
    finalAction = value;
    if (value.citation) expect('verify_source_citation', { citation: value.citation });
    if (['propose', 'abstain_infeasible'].includes(value.action)) {
      const preview = { args: { ...value.options, record: value.record }, completed: false };
      expect('preview_plan', preview.args, { preview });
      if (value.action === 'propose') expect('propose_planning_context', { record: value.record }, { preview });
    }
  }
  function observeCost(cost, meta) {
    const billed = Number.isFinite(cost) && cost >= 0 ? cost : null;
    spend.push(billed);
    if (!comparisonProfile) return;
    const { role, started } = pending;
    role.spendUsd = role.spendUsd === null || billed === null ? null : role.spendUsd + billed;
    if (billed === null) role.unknownCostCalls++;
    role.elapsedMs += meta?.elapsedMs ?? (performance.now() - started);
    if (typeof meta?.servedModel === 'string' && !role.servedModels.includes(meta.servedModel)) {
      role.servedModels.push(meta.servedModel);
    }
  }
  return {
    beginTurn() {
      if (turns.length >= EVAL_LIMITS.maxUserTurns || active) reject('server_user_turn_limit');
      active = { completions: 0, toolAttempts: 0, inputTokens: 0, generatedTokens: 0, directedBridgeCalls: 0 };
      turns.push(active);
      finalAction = undefined;
      modelRequestedRead = false;
      if (comparisonProfile) retryCounts.push(0);
    },
    endTurn() {
      if (unchecked) observeCost(null);
      unchecked = false;
      pending = undefined;
      active = undefined;
      allowed = [];
    },
    request(request, meta) {
      if (comparisonProfile?.nullModel) reject('server_completion_limit');
      if (comparisonProfile && meta?.retry && unchecked) {
        observeCost(null, meta);
        unchecked = false;
      }
      if (violation || !active || unchecked || active.completions >= limits.completions) reject('server_completion_limit');
      allowed = [];
      finalAction = undefined;
      modelRequestedRead = false;
      const remaining = EVAL_LIMITS.generatedTokens - active.generatedTokens;
      const estimated = estimatedInputTokens(request);
      const decision = comparisonProfile && meta?.routePath === '/v1/systemone';
      if ((decision ? remaining < 1 : !Number.isSafeInteger(request.max_tokens) || request.max_tokens < 1 || request.max_tokens > remaining) ||
          estimated > EVAL_LIMITS.inputTokens || active.inputTokens + estimated > EVAL_LIMITS.inputTokens * limits.completions) {
        reject('server_token_limit');
      }
      advertised = new Set(Array.isArray(request.tools) ? request.tools.map(tool => tool?.function?.name).filter(Boolean) : []);
      if (advertised.size && (arm !== 'C3' || active.completions === limits.completions - 1 ||
          active.toolAttempts >= limits.toolAttempts)) reject('server_disabled_tools');
      active.completions++;
      if (comparisonProfile) {
        const role = roleTelemetry[meta?.roleTag === 'router' ? 'router' : 'primary'];
        role.calls++;
        pending = { role, started: performance.now() };
        if (meta?.retry) retryCounts[turns.length - 1]++;
      }
      unchecked = true;
    },
    response(response, meta) {
      if (!active || !unchecked) reject('server_unexpected_completion');
      unchecked = false;
      observeCost(response?.usage?.cost, meta);
      const message = response?.choices?.[0]?.message;
      const calls = message?.tool_calls;
      const content = normalizeContent(message?.content);
      const { raw, lookup } = parseEvalActionResponse(content, arm === 'C1' || (arm === 'C3' && !advertised.size));
      const natives = calls == null ? 0 : Array.isArray(calls) ? calls.length : 1;
      let selection;
      let attempt;
      if (lookup) {
        if (raw) {
          const { action: _action, ...args } = raw;
          selection = args;
        }
        attempt = lookupAttempt(selection);
      }
      const nativeReads = Array.isArray(calls) ? calls.map(call => {
        if (call?.function?.name !== 'read_synthetic_file') return null;
        const args = parse(call.function.arguments);
        return lookupAttempt(args, args && typeof args === 'object' && !Array.isArray(args) ? 'pending_bridge' : 'invalid_arguments');
      }) : [];
      const requestedReads = (lookup ? 1 : 0) + nativeReads.filter(Boolean).length;
      modelLookupRequests += requestedReads;
      modelRequestedRead = requestedReads > 0;
      active.toolAttempts += natives + (lookup ? 1 : 0);
      const unadvertisedNative = natives && (!advertised.size ||
        (Array.isArray(calls) && calls.some(call => !advertised.has(call?.function?.name))));
      if (active.toolAttempts > limits.toolAttempts || (lookup && active.completions >= limits.completions) || unadvertisedNative) {
        for (const entry of [attempt, ...nativeReads].filter(Boolean)) entry.validation = 'budget_rejected';
        reject('server_tool_limit');
      }
      let usage;
      try { usage = completionUsage(response?.usage); }
      catch { reject('server_missing_token_usage'); }
      active.inputTokens += usage.input;
      active.generatedTokens += usage.generated;
      if (comparisonProfile) {
        pending.role.inputTokens += usage.input;
        pending.role.generatedTokens += usage.generated;
      }
      if (usage.input > EVAL_LIMITS.inputTokens || active.inputTokens > EVAL_LIMITS.inputTokens * limits.completions ||
          active.generatedTokens > EVAL_LIMITS.generatedTokens) {
        reject('server_token_limit');
      }
      if (natives) {
        if (!Array.isArray(calls)) return;
        for (const [index, call] of calls.entries()) {
          const args = parse(call?.function?.arguments);
          const method = call?.function?.name;
          if (EVAL_TOOL_METHODS.includes(method) && args && typeof args === 'object' && !Array.isArray(args)) {
            expect(method, args, { directed: true, lookup: nativeReads[index] });
          }
        }
      } else if (lookup) {
        try { expect('read_synthetic_file', parseEvalLookup(selection), { directed: true, lookup: attempt }); }
        catch { attempt.validation = 'invalid_arguments'; }
      } else {
        const action = actionSchema.safeParse(raw);
        if (action.success) expectAction(action.data);
      }
    },
    get finalAction() { return finalAction; },
    ...(comparisonProfile ? {
      lastTurnWasDeterministic() {
        return comparisonProfile.allowZeroCompletionTurn === true && turns.at(-1)?.completions === 0;
      },
      authorizeDeterministicAction(raw) {
        if (!comparisonProfile.allowZeroCompletionTurn || violation || !active || active.completions || finalAction) {
          reject('server_unexpected_deterministic_action');
        }
        expectAction(actionSchema.parse(raw));
      },
    } : {}),
    bridge(method, args) {
      if (violation || !active || unchecked) reject('server_unexpected_bridge_call');
      const index = allowed.findIndex(entry => entry.method === method && isDeepStrictEqual(entry.args, args));
      if (index < 0) {
        if (!comparisonProfile?.allowDeterministicTransitions || !readOnlyMethods.has(method) || !allowedMethods.has(method) ||
            (method === 'read_synthetic_file' && modelRequestedRead)) {
          reject('server_unexpected_bridge_call');
        }
        const lookup = method === 'read_synthetic_file' ? lookupAttempt(args) : undefined;
        if (++active.toolAttempts > limits.toolAttempts || ++active.directedBridgeCalls > limits.toolAttempts) {
          if (lookup) lookup.validation = 'budget_rejected';
          reject('server_tool_limit');
        }
        return lookup;
      }
      const [entry] = allowed.splice(index, 1);
      if (entry.directed && ++active.directedBridgeCalls > limits.toolAttempts) reject('server_tool_limit');
      if (entry.preview) {
        if (method === 'preview_plan') return { completePreview() { entry.preview.completed = true; } };
        if (!entry.preview.completed) reject('server_unexpected_bridge_call');
        return { requiredPreview: entry.preview.args };
      }
      return entry.lookup;
    },
    compare(reported) {
      const fields = ['completions', 'toolAttempts', 'inputTokens', 'generatedTokens'];
      const agrees = turns.length === reported.length && turns.every((turn, index) =>
        fields.every(field => turn[field] - (field === 'completions' ? retryCounts[index] ?? 0 : 0) === reported[index][field]) &&
        (turn.completions > 0 || !comparisonProfile || comparisonProfile.allowZeroCompletionTurn));
      return { turns, spend, lookups, modelLookupRequests, violation, failure: violation ?? (agrees ? null : 'server_budget_disagreement'),
        ...(comparisonProfile ? { roleTelemetry } : {}) };
    },
  };
}
