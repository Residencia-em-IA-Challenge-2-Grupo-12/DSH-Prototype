import { createServer } from 'node:http';
import { assertTransport, EVAL_RUNNER_ORIGIN } from '../../foundation/eval-transport.mjs';
import { SCHEMA_COMPAT_MODES } from '../single-agent/tool-definitions.mjs';
import { createStateMachineEvalSession, createStateMachinePairedSession } from './session.mjs';

async function readJson(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 512_000) throw new Error('Request body too large');
    chunks.push(chunk);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object');
  return value;
}

export async function startStateMachineServer({
  host = '127.0.0.1', port = 0, transport = 'loopback', completeChat, completeChatForRun,
  nullModel = false, model = 'unspecified-model', revision = '1', mode = nullModel ? 'scripted' : 'live',
  schemaCompat = 'standard', architectureId = nullModel ? 'approach-a2-null' : 'approach-a2',
  roles = { primary: { model, provider: 'unspecified', endpoint: 'unspecified', schemaCompat } },
  engineName = 'State-machine HTTP',
} = {}) {
  assertTransport(transport);
  const composeBind = transport === 'compose-eval' && host === '0.0.0.0' && port === 4180;
  if (!composeBind && !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) {
    throw new Error('State-machine HTTP runner must bind to loopback or the explicit Compose socket');
  }
  const perRunCompleter = transport === 'compose-eval' && typeof completeChatForRun === 'function';
  if (!nullModel && !perRunCompleter && typeof completeChat !== 'function') throw new Error('A completer is required');
  if (!SCHEMA_COMPAT_MODES.includes(schemaCompat) || !['scripted', 'live'].includes(mode)) {
    throw new Error('Invalid state-machine engine configuration');
  }
  const harness = 'state-machine-http-v1';
  const engine = { name: engineName, revision, mode, model, harness, architectureId, roles: structuredClone(roles), nullModel };
  const sessions = new Map();
  const server = createServer(async (req, res) => {
    const send = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(payload));
    };
    try {
      const { pathname } = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && pathname === '/health') return send(200, { ok: true, ...engine, schemaCompat });
      if (req.method === 'POST' && pathname === '/sessions') {
        const body = await readJson(req);
        const profile = body.sessionProfile ?? 'v1';
        if (body.version !== 1 || !['v1', 'paired-replay', 'eval-v2'].includes(profile)) {
          return send(400, { error: 'Unsupported runner session profile or version' });
        }
        let complete = completeChat;
        if (!nullModel && perRunCompleter) {
          if (typeof body.runnerToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.runnerToken)) {
            return send(400, { error: 'A per-run model gateway token is required' });
          }
          complete = completeChatForRun(body.runnerToken);
        }
        const shared = { student: body.student, locale: body.locale ?? 'en', clock: body.clock,
          toolBridge: body.toolBridge, transport, completeChat: complete, model, nullModel };
        const session = profile === 'eval-v2'
          ? createStateMachineEvalSession({ ...shared, mode: body.mode, preload: body.preload })
          : createStateMachinePairedSession(shared);
        sessions.set(session.sessionId, session);
        return send(200, { sessionId: session.sessionId, engine, schemaCompat,
          usage: { availability: nullModel ? 'not_applicable' : 'unknown' } });
      }
      const match = /^\/sessions\/([^/]+)(?:\/([^/]+))?$/.exec(pathname);
      if (match) {
        const [, id, endpoint] = match;
        const session = sessions.get(id);
        if (!session) return send(404, { error: 'Session not found' });
        if (req.method === 'DELETE' && !endpoint) {
          sessions.delete(id);
          return send(200, {});
        }
        if (req.method === 'GET' && endpoint === 'snapshot') return send(200, session.snapshot());
        if (req.method === 'POST' && ['prompt', 'answer', 'cancel-question'].includes(endpoint)) {
          const body = await readJson(req);
          if (endpoint === 'prompt') return send(200, await session.prompt(body.text));
          if (endpoint === 'answer') return send(200, await session.answer(body.requestId, body.answers));
          return send(200, session.cancelQuestion(body.requestId));
        }
      }
      return send(404, { error: 'Unknown runner endpoint' });
    } catch (error) {
      return send(400, { error: error.message });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host === '[::1]' ? '::1' : host, resolve);
  });
  const address = server.address();
  return {
    url: composeBind ? EVAL_RUNNER_ORIGIN : `http://${host === '::1' ? '[::1]' : host}:${address.port}`,
    port: address.port,
    close: () => new Promise((resolve, reject) => {
      sessions.clear();
      server.close(error => error ? reject(error) : resolve());
    }),
  };
}
