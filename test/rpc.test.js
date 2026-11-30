'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Rpc } = require('../src/rpc');

function fakeFetch(responses) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push(JSON.parse(init.body));
    const r = responses.shift();
    if (r instanceof Error) throw r;
    return { status: r.status, ok: r.status >= 200 && r.status < 300, json: async () => r.body };
  };
  fn.calls = calls;
  return fn;
}

test('retries on 429 and 5xx, then succeeds', async () => {
  const f = fakeFetch([
    { status: 429, body: {} },
    { status: 503, body: {} },
    new Error('socket hang up'),
    { status: 200, body: { result: { context: { slot: 7 }, value: [null] } } },
  ]);
  const rpc = new Rpc('http://x', { fetchImpl: f, baseDelayMs: 1 });
  const r = await rpc.getMultipleAccounts(['a']);
  assert.equal(r.slot, 7);
  assert.equal(f.calls.length, 4);
  assert.equal(f.calls[0].params[1].encoding, 'jsonParsed');
});

test('does not retry a 400 and gives up after max retries', async () => {
  const f = fakeFetch([{ status: 400, body: {} }]);
  await assert.rejects(new Rpc('http://x', { fetchImpl: f, baseDelayMs: 1 }).call('getSlot', []), /HTTP 400/);
  const g = fakeFetch(Array.from({ length: 10 }, () => ({ status: 500, body: {} })));
  await assert.rejects(new Rpc('http://x', { fetchImpl: g, baseDelayMs: 1, maxRetries: 2 }).call('getSlot', []), /HTTP 500/);
  assert.equal(g.calls.length, 3);
});

test('batches getMultipleAccounts in chunks of 100', async () => {
  const f = fakeFetch([
    { status: 200, body: { result: { context: { slot: 1 }, value: Array(100).fill(null) } } },
    { status: 200, body: { result: { context: { slot: 2 }, value: Array(50).fill(null) } } },
  ]);
  const r = await new Rpc('http://x', { fetchImpl: f }).getMultipleAccounts(Array.from({ length: 150 }, (_, i) => 'a' + i));
  assert.equal(r.accounts.length, 150);
  assert.equal(f.calls.length, 2);
});
