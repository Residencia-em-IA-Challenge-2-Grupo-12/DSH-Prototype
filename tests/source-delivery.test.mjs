import test from 'node:test';
import assert from 'node:assert/strict';
import { createSourceDeliveryVerifier } from '../src/foundation/source-delivery.mjs';

const args = { path: 'notes/handbook.pdf', pageStart: 4, pageEnd: 4 };
const result = { pages: [{ page: 4, text: 'Only page four contains this passage.' }] };
const native = (payload, selection = args) => [{
  role: 'assistant', tool_calls: [{ id: 'read', function: { name: 'read_synthetic_file', arguments: JSON.stringify(selection) } }],
}, { role: 'tool', tool_call_id: 'read', content: JSON.stringify(payload) }];
const continuation = payload => [
  { role: 'assistant', content: JSON.stringify({ action: 'needs_lookup', ...args }) },
  { role: 'user', content: JSON.stringify({ lookupResult: payload }) },
];

test('source delivery reconciles native tools and lookup continuations with each supported envelope', () => {
  const delivery = createSourceDeliveryVerifier();
  delivery.served(args, result);
  for (const payload of [result, { isError: false, result }, { ok: true, result }]) {
    for (const history of [native(payload), continuation(payload)]) {
      const { sources, receipt } = delivery.inspect(history);
      assert.deepEqual(receipt, { servedReadResults: 1, presentReadResults: 1 });
      assert.deepEqual(sources.read(args.path, 4), [result.pages[0].text]);
      assert.deepEqual(sources.read(args.path, 5), []);
    }
  }
  for (const history of [native({ isError: true, result }), continuation({ ok: false, result }),
    native(result, { ...args, pageEnd: 5 }), native({ pages: [] }),
    [native(result)[1]], [native(result)[0], { role: 'user', content: JSON.stringify(result) }]]) {
    const { sources, servedSources, receipt } = delivery.inspect(history);
    assert.equal(receipt.presentReadResults, 0);
    assert.deepEqual(sources.read(args.path, 4), []);
    assert.deepEqual(servedSources.read(args.path, 4), [result.pages[0].text]);
  }
});

test('source delivery verifies preload bytes and preserves raw JSON text files', () => {
  const packet = { files: [{ path: 'notes/source.json', text: '{"deadline":"2031-02-20"}' }], pdfs: [] };
  const bytes = JSON.stringify(packet);
  const delivery = createSourceDeliveryVerifier({ packet, bytes });
  const file = packet.files[0];
  const snapshot = delivery.inspect([{ role: 'system', content: 'System\n--- PRELOAD ---\n' + bytes + '\n--- CAPABILITIES ---\n' }]);
  assert.equal(snapshot.receipt.preloadPresent, true);
  assert.deepEqual(snapshot.sources.read(file.path), [file.text]);
  assert.equal(delivery.inspect([{ role: 'user', content: bytes }]).receipt.preloadPresent, false);
  delivery.served({ path: file.path }, file.text);
  const history = native(file.text, { path: file.path });
  history[1].content = file.text;
  const delivered = delivery.inspect(history);
  assert.deepEqual(delivered.sources.read(file.path), [file.text]);
  assert.equal(delivered.receipt.presentReadResults, 1);
});
