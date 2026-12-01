import { randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { z } from 'zod';
import { validateSourceCitation } from '../cold-start-context.mjs';
import { createSourceDeliveryVerifier } from '../foundation/source-delivery.mjs';
import {
  assertTransport, EVAL_EVALUATOR_ORIGIN, EVAL_RUNNER_ORIGIN, syntheticHttpUrl, TOOL_BRIDGE_ROUTE,
} from '../foundation/eval-transport.mjs';

const questionOptionSchema = z.object({
  label: z.string().min(1),
  description: z.string().optional(),
});

const questionItemSchema = z.object({
  id: z.string().min(1),
  groupId: z.string().min(1).optional(),
  question: z.string().min(1),
  options: z.array(questionOptionSchema).default([]),
});

const snapshotSchema = z.object({
  messages: z.array(z.object({
    type: z.enum(['user', 'assistant', 'system']),
    text: z.string(),
  })).default([]),
  question: z.object({
    requestId: z.string().min(1),
    questions: z.array(questionItemSchema).min(1),
  }).nullable().default(null),
  busy: z.boolean().default(false),
  error: z.string().nullable().default(null),
});

const usageSchema = z.discriminatedUnion('availability', [
  z.strictObject({ availability: z.literal('unknown') }),
  z.strictObject({ availability: z.literal('not_applicable') }),
  z.strictObject({
    availability: z.literal('available'),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
  }),
]);

const sessionStartSchema = z.object({
  sessionId: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/),
  engine: z.object({
    name: z.string().min(1).optional(),
    revision: z.string().min(1).optional(),
    mode: z.enum(['scripted', 'live']).optional(),
    model: z.string().min(1).nullable().optional(),
    harness: z.string().min(1).nullable().optional(),
  }).optional(),
  usage: usageSchema.optional(),
});

async function readJsonBody(req, limit = 512_000) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > limit) throw new Error('Tool bridge request too large');
  }
  return raw ? JSON.parse(raw) : {};
}

function tokenMatches(actual, expected) {
  if (typeof actual !== 'string') return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function supports(citation, sources) {
  try {
    await validateSourceCitation(citation, null, sources);
    return true;
  } catch {
    return false;
  }
}

// One observer per reference run. Trusted bridge results and provider-bound
// request history are reconciled independently. Only verdicts enter the report.
export function createReplaySourceAudit() {
  const delivery = createSourceDeliveryVerifier();
  let observedRequest;
  const proposals = new Map();

  return {
    observeRequest(messages) {
      observedRequest = delivery.inspect(messages);
    },
    async observeTool(method, args, result) {
      if (method === 'read_synthetic_file') {
        delivery.served(args, result);
      } else if (method === 'propose_planning_context') {
        // Snapshot the request that produced the proposal. A subsequent read
        // cannot retrospectively substantiate the earlier proposal.
        if (!observedRequest) {
          proposals.set(result.id, { outcome: 'not_observed', reason: 'request_not_observed',
            detail: 'The model request for the proposal was not observed.' });
          return;
        }
        const { sources: delivered, servedSources: served } = observedRequest;
        const citations = result.record.courses.map(course => course.citation);
        const present = await Promise.all(citations.map(citation => supports(citation, delivered)));
        const available = await Promise.all(citations.map(citation => supports(citation, served)));
        const missing = present.filter((found, index) => !found && available[index]).length;
        const unsupported = available.filter(found => !found).length;
        proposals.set(result.id, {
          outcome: missing || unsupported ? 'fail' : 'pass',
          ...(missing || unsupported ? { reason: missing && unsupported ? 'mixed_source_failures'
            : missing ? 'source_not_delivered' : 'source_not_served' } : {}),
          detail: missing || unsupported
            ? `Source handoff missing for ${missing} citation(s). Source not served before the proposal request for ${unsupported} citation(s).`
            : 'The cited evidence was present in the model request that produced the proposal.',
        });
      }
    },
    proposalDelivery(revisionId) {
      return proposals.get(revisionId) ?? { outcome: 'not_observed', reason: 'submission_not_observed',
        detail: 'A trusted submission for this review was not observed.' };
    },
  };
}

/**
 * Private per-run loopback HTTP bridge exposing ONLY `service.agent.call`
 * (backed by StudyBoundary). External runners (e.g. StudyBuddy FastAPI,
 * non-DSH single-agent loops, or delegation prototypes) can read staged
 * files/calendar and propose plans/context without ever gaining approval or
 * calendar-write access.
 */
export async function startTrustedToolBridge({ student, service, transport = 'loopback', mountToolBridge, sourceAudit }) {
  assertTransport(transport);
  if (mountToolBridge !== undefined && (transport !== 'compose-eval' || typeof mountToolBridge !== 'function')) {
    throw new Error('Shared tool bridge requires Compose transport');
  }
  const compose = transport === 'compose-eval';
  const token = randomBytes(24).toString('hex');
  const calledTools = new Set();
  const handle = async (req, res) => {
    const send = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(payload));
    };
    try {
      if (req.method !== 'POST' || req.url !== TOOL_BRIDGE_ROUTE) return send(404, { ok: false, error: 'Unknown tool bridge route' });
      if (!tokenMatches(req.headers['x-study-run-token'], token)) return send(401, { ok: false, error: 'Unauthorized tool bridge token' });
      const { method, args } = await readJsonBody(req);
      if (typeof method !== 'string' || !method) return send(400, { ok: false, error: 'Tool method is required' });
      if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) {
        return send(400, { ok: false, error: 'Tool args must be an object' });
      }
      const result = await service.agent.call(method, { ...(args || {}), student });
      calledTools.add(method);
      await sourceAudit?.observeTool(method, args ?? {}, result);
      return send(200, { ok: true, result });
    } catch (error) {
      const forbidden = /not available|does not match|outside synthetic workspace/i.test(error.message);
      return send(forbidden ? 403 : 400, { ok: false, error: error.message });
    }
  };
  const bridge = { token, calledTools: () => [...calledTools].sort() };
  if (mountToolBridge) {
    return { ...bridge, url: EVAL_EVALUATOR_ORIGIN + TOOL_BRIDGE_ROUTE, close: mountToolBridge(handle) };
  }
  const server = http.createServer(handle);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(compose ? 4181 : 0, compose ? '0.0.0.0' : '127.0.0.1', resolve);
  });
  const { port } = server.address();
  return {
    ...bridge,
    url: (compose ? EVAL_EVALUATOR_ORIGIN : `http://127.0.0.1:${port}`) + TOOL_BRIDGE_ROUTE,
    close: () => new Promise(resolve => server.close(() => resolve())),
  };
}

/**
 * Harness-agnostic loopback HTTP/JSON runner adapter for `runPortableReplay`.
 * Compatible with any language/stack (Python FastAPI StudyBuddy, Node non-DSH
 * tool loops, or runtime-defined delegating agents).
 */
export function createHttpRunnerAdapter({
  url, engine = {}, timeoutMs, draftRequest, transport = 'loopback', fetchImpl = fetch, mountToolBridge, runnerToken, sourceAudit,
} = {}) {
  const effectiveTimeoutMs = timeoutMs ?? (engine.mode === 'live' ? 300_000 : 30_000);
  const parsed = syntheticHttpUrl(url, {
    transport, peer: EVAL_RUNNER_ORIGIN, routes: transport === 'compose-eval' ? ['/'] : undefined,
    message: 'External runner URL must be loopback HTTP or the explicit Compose runner',
  });
  const base = parsed.origin + parsed.pathname.replace(/\/+$/, '');
  if (runnerToken !== undefined && (transport !== 'compose-eval' || parsed.origin !== EVAL_RUNNER_ORIGIN)) {
    throw new Error('A per-run model gateway token requires the fixed Compose runner');
  }
  async function request(method, route, body) {
    const response = await fetchImpl(base + route, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(effectiveTimeoutMs),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`External runner ${response.status} on ${method} ${route}: ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : {};
  }

  return {
    engine: {
      name: engine.name || 'External HTTP runner',
      revision: engine.revision,
      mode: engine.mode || 'scripted',
      model: engine.model ?? null,
      harness: engine.harness ?? 'http-runner-v1',
      tools: engine.tools || [],
    },
    draftRequest,
    async createSession({ bundle, service, runId }) {
      const { manifest } = bundle;
      const bridge = await startTrustedToolBridge({ student: manifest.student, service, transport, mountToolBridge, sourceAudit });
      let sessionId = null;
      let reportedEngine = {};
      let reportedUsage = null;
      try {
        const started = sessionStartSchema.parse(await request('POST', '/sessions', {
          version: 1,
          runId,
          student: manifest.student,
          locale: manifest.locale,
          clock: manifest.clock,
          ...(transport === 'loopback' ? { sources: manifest.sources } : {}),
          ...(runnerToken !== undefined ? { runnerToken } : {}),
          toolBridge: {
            url: bridge.url,
            token: bridge.token,
            methods: typeof service.agent.allowedMethods === 'function' ? service.agent.allowedMethods() : [],
          },
        }));
        sessionId = started.sessionId;
        if (started.engine) reportedEngine = started.engine;
        if (started.usage) reportedUsage = started.usage;
      } catch (error) {
        await bridge.close();
        throw error;
      }

      const captureUsage = payload => {
        if (payload?.usage) reportedUsage = usageSchema.parse(payload.usage);
      };
      return {
        async snapshot() {
          const payload = await request('GET', `/sessions/${encodeURIComponent(sessionId)}/snapshot`);
          captureUsage(payload);
          return snapshotSchema.parse(payload);
        },
        async prompt(text) {
          const payload = await request('POST', `/sessions/${encodeURIComponent(sessionId)}/prompt`, { text });
          captureUsage(payload);
          return snapshotSchema.parse(payload);
        },
        async answer(requestId, answers) {
          const payload = await request('POST', `/sessions/${encodeURIComponent(sessionId)}/answer`, { requestId, answers });
          captureUsage(payload);
          return snapshotSchema.parse(payload);
        },
        async cancelQuestion(requestId) {
          const payload = await request('POST', `/sessions/${encodeURIComponent(sessionId)}/cancel-question`, { requestId });
          captureUsage(payload);
          return snapshotSchema.parse(payload);
        },
        ...(sourceAudit ? { sourceDelivery: revisionId => sourceAudit.proposalDelivery(revisionId) } : {}),
        engineMetadata() {
          return {
            engine: {
              ...reportedEngine,
              tools: bridge.calledTools(),
            },
            ...(reportedUsage ? { usage: reportedUsage } : {}),
          };
        },
        async close() {
          try {
            if (sessionId) await request('DELETE', `/sessions/${encodeURIComponent(sessionId)}`).catch(() => {});
          } finally {
            await bridge.close();
          }
        },
      };
    },
  };
}
