import { isDeepStrictEqual } from 'node:util';
import { createDisclosedSources } from '../cold-start-context.mjs';
import { parseActionJson } from '../runners/single-agent/eval-session.mjs';

function parseJson(value) {
  try { return JSON.parse(value); } catch { return undefined; }
}

function sourcePayload(value) {
  if (value?.isError === true || value?.ok === false) return undefined;
  if (value?.isError === false || value?.ok === true) return value.result;
  return value;
}

function disclose(sources, path, result) {
  if (typeof result === 'string') {
    if (!/\.pdf$/i.test(path)) {
      sources.disclose(path, result);
      return;
    }
    const pages = result.split('\f');
    if (pages.at(-1) === '') pages.pop();
    pages.forEach((text, index) => sources.disclose(path, text, index + 1));
    return;
  }
  for (const { page, text } of result.pages) sources.disclose(path, text, page);
}

function disclosePreload(sources, { files, pdfs }) {
  for (const { path, text } of files) sources.disclose(path, text);
  for (const { path, pages } of pdfs) disclose(sources, path, { pages });
}

function lookupSelection(assistant, continuation) {
  if (continuation?.role !== 'user' || typeof continuation.content !== 'string') return undefined;
  const envelope = parseJson(continuation.content.split('\n', 1)[0])?.lookupResult;
  if (envelope === undefined) return undefined;
  let action;
  try { action = parseActionJson(assistant.content); } catch { return undefined; }
  if (action?.action !== 'needs_lookup') return undefined;
  const { action: _action, ...args } = action;
  return { args, payloads: [sourcePayload(envelope)] };
}

// Reconcile trusted bridge results with an outbound request snapshot. Later
// reads and ordinary assistant/operator prose cannot supply evidence for it.
export function createSourceDeliveryVerifier(preload) {
  const reads = [];
  return {
    served(args, result) {
      if (!reads.some(read => isDeepStrictEqual(read.args, args) && isDeepStrictEqual(read.result, result))) {
        reads.push(structuredClone({ args, result }));
      }
    },
    inspect(messages) {
      const sources = createDisclosedSources();
      const servedSources = createDisclosedSources();
      const preloadPresent = Boolean(preload && messages[0]?.role === 'system' &&
        messages[0].content?.includes('\n--- PRELOAD ---\n' + preload.bytes + '\n--- CAPABILITIES ---\n'));
      if (preload) disclosePreload(servedSources, preload.packet);
      if (preloadPresent) disclosePreload(sources, preload.packet);
      for (const { args, result } of reads) disclose(servedSources, args.path, result);

      const observed = new Set();
      const match = (args, payloads) => {
        if (!args) return;
        const read = reads.find(item => isDeepStrictEqual(item.args, args) &&
          payloads.some(payload => isDeepStrictEqual(item.result, payload)));
        if (!read || observed.has(read)) return;
        observed.add(read);
        disclose(sources, read.args.path, read.result);
      };

      let nativeCalls = new Map();
      for (const [index, message] of messages.entries()) {
        if (message.role === 'tool') {
          const args = nativeCalls.get(message.tool_call_id);
          nativeCalls.delete(message.tool_call_id);
          const parsed = typeof message.content === 'string' ? parseJson(message.content) : message.content;
          const payloads = parsed === undefined ? [message.content] : [sourcePayload(parsed)];
          // Text files can themselves contain serialized JSON. Prefer an
          // exact trusted raw string unless this is explicitly a result envelope.
          if (typeof message.content === 'string' && parsed !== undefined &&
              parsed?.isError === undefined && parsed?.ok === undefined) payloads.push(message.content);
          match(args, payloads);
          continue;
        }
        nativeCalls = new Map();
        if (message.role !== 'assistant') continue;
        for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
          if (call?.function?.name === 'read_synthetic_file') {
            nativeCalls.set(call.id, parseJson(call.function.arguments));
          }
        }
        const lookup = lookupSelection(message, messages[index + 1]);
        if (lookup) match(lookup.args, lookup.payloads);
      }
      return { sources, servedSources, receipt: {
        ...(preload ? { preloadPresent } : {}), servedReadResults: reads.length, presentReadResults: observed.size,
      } };
    },
  };
}
