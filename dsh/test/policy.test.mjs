import test from 'node:test';
import assert from 'node:assert/strict';
import { foldNodes, selectRange, createPolicy, resolveConfig } from '../policy.mjs';

function fixture(count) {
  let nodes = [{ seq: 0, kind: 'system/message' }];
  let seq = 1;
  for (let i = 0; i < count; i++) {
    nodes = foldNodes(nodes, { seq: seq++, type: 'user/message', surfaceOp: 'append' });
    nodes = foldNodes(nodes, { seq: seq++, type: 'assistant/message', surfaceOp: 'append' });
    nodes = foldNodes(nodes, { seq: seq++, type: 'tool/result', surfaceOp: 'append' });
  }
  return nodes;
}
const config = resolveConfig({});
const route = { provider: 'magpie', model: 'imported-3/gpt-6.1-sol' };
const signal = new AbortController().signal;

test('95 replies compact before the next request, retain 12 replies and tool results', async () => {
  let nodes = fixture(95);
  const calls = [];
  const agent = { session: {} };
  const policy = createPolicy(config, {
    read: () => nodes,
    balancedBefore: () => true, balancedAfter: () => true,
    async compact(start, end) {
      calls.push([start, end]);
      nodes = foldNodes(nodes, { seq: 9999, type: 'user/message', surfaceOp: { op: 'replace', startSeq: start, endSeq: end } });
    },
  });
  const decision = { accepted: true, messages: [], startsRequestSeries: true };
  assert.equal(await policy.preStep({ agent, modelSelection: route, signal }, async () => decision), decision);
  assert.deepEqual(calls, [[1, 249]]);
  assert.equal(nodes.filter(n => n.kind === 'assistant/message').length, 12);
  assert.equal(nodes.at(-1).seq, 285);
  await policy.preStep({ agent, modelSelection: route, signal }, async () => decision);
  assert.equal(calls.length, 1);
});

test('94 replies and unrelated routes delegate without compaction', async () => {
  let calls = 0;
  const policy = createPolicy(config, { read: () => fixture(94), balancedBefore: () => true, balancedAfter: () => true, compact: async () => { calls++; } });
  await policy.preStep({ agent: { session: {} }, modelSelection: route, signal }, async () => 'ok');
  await policy.preStep({ agent: { session: {} }, modelSelection: { provider: 'other', model: 'other' }, signal }, async () => 'ok');
  assert.equal(calls, 0);
});

test('105-reply upstream failure compacts and retries once, never loops', async () => {
  let nodes = fixture(105), calls = 0, delegates = 0;
  const agent = { session: {} };
  const policy = createPolicy(config, { read: () => nodes, route: () => route, balancedBefore: () => true, balancedAfter: () => true, async compact(start, end) { calls++; nodes = foldNodes(nodes, { seq: 9999, type: 'user/message', surfaceOp: { op: 'replace', startSeq: start, endSeq: end } }); } });
  const payload = { agent, turn: 2, step: 1, failure: { code: 'INVALID_REQUEST', message: 'This conversation has reached 105 model turns. (session_turn_limit_exceeded)' }, signal };
  assert.deepEqual(await policy.requestError(payload, async () => { delegates++; }), { kind: 'retry' });
  assert.equal(nodes.filter(n => n.kind === 'assistant/message').length, 12);
  assert.equal(await policy.requestError(payload, async () => { delegates++; }), undefined);
  assert.equal(calls, 1); assert.equal(delegates, 1);
});

test('unrelated errors, cancellation and failed summaries never authorize retry', async () => {
  const agent = { session: {} };
  let calls = 0;
  const policy = createPolicy(config, { read: () => fixture(105), balancedBefore: () => true, balancedAfter: () => true, async compact() { calls++; throw Error('summary failed'); } });
  assert.equal(await policy.requestError({ agent, turn: 1, step: 1, failure: { message: 'HTTP 400 other error' }, signal }, async () => 'delegated'), 'delegated');
  await assert.rejects(policy.preStep({ agent, modelSelection: route, signal }, async () => 'must not dispatch'), /summary failed/);
  const aborted = AbortSignal.abort(Error('cancelled'));
  await assert.rejects(policy.preStep({ agent, modelSelection: route, signal: aborted }, async () => 'bad'), /cancelled/);
  assert.equal(calls, 1);
});

test('range never splits a tool pair and uses surface order, not numeric seq order', () => {
  const nodes = fixture(80);
  const range = selectRange(nodes, 12, seq => seq !== 205, () => true);
  assert.deepEqual(range, { start: 1, end: 203 });
  const replaced = foldNodes(nodes, { seq: 9999, type: 'user/message', surfaceOp: { op: 'replace', startSeq: 1, endSeq: 204 } });
  assert.deepEqual(selectRange(replaced, 2, () => true, () => true), { start: 9999, end: 234 });
  assert.equal(replaced[0].seq, 0);
});

test('large histories are compacted in bounded summary requests', async () => {
  let nodes = fixture(250), seq = 10000;
  const sizes = [];
  const policy = createPolicy(config, {
    read: () => nodes, balancedBefore: () => true, balancedAfter: () => true,
    async compact(start, end) {
      const from = nodes.findIndex(n => n.seq === start), to = nodes.findIndex(n => n.seq === end);
      sizes.push(nodes.slice(from, to + 1).filter(n => n.kind === 'assistant/message').length);
      nodes = foldNodes(nodes, { seq: seq++, type: 'user/message', surfaceOp: { op: 'replace', startSeq: start, endSeq: end } });
    },
  });
  assert.equal(await policy.preStep({ agent: { session: {} }, modelSelection: route, signal }, async () => 'ok'), 'ok');
  assert.deepEqual(sizes, [96, 96, 46]);
  assert.equal(nodes.filter(n => n.kind === 'assistant/message').length, 12);
});

test('error recovery checks route and preserves the original failure when summary fails', async () => {
  let calls = 0, warns = 0;
  const agent = { session: {} }, payload = { agent, turn: 1, step: 1, provider: route.provider, failure: { code: 'session_turn_limit_exceeded', message: 'limit' }, signal };
  const deps = { read: () => fixture(105), route: () => route, balancedBefore: () => true, balancedAfter: () => true, async compact() { calls++; throw Error('summary unavailable'); }, warn() { warns++; } };
  const policy = createPolicy(config, deps);
  const original = { kind: 'fail', failure: payload.failure };
  assert.equal(await policy.requestError(payload, async () => original), original);
  assert.equal(await policy.requestError(payload, async () => original), original);
  assert.equal(calls, 1); assert.equal(warns, 1);
  const unrelated = createPolicy(config, { ...deps, route: () => ({ provider: 'other', model: route.model }) });
  assert.equal(await unrelated.requestError(payload, async () => original), original);
  assert.equal(calls, 1);
});

test('configuration rejects impossible retention and unsupported fields', () => {
  assert.throws(() => resolveConfig({ maxAssistantMessages: 12, retainAssistantMessages: 12 }), /retain/);
  assert.throws(() => resolveConfig({ maxAssistantMessages: 0 }), /positive/);
  assert.throws(() => resolveConfig({ unknown: true }), /unknown/);
});
