import test from 'node:test';
import assert from 'node:assert/strict';
import { createHook } from '../hooks.mjs';

const options = { enabled: true, models: ['m'], summaryBaseUrl: 'https://summary.example/v1', summaryModel: 's', apiKeyEnv: 'KEY', directSummaryEndpoint: true, gatewayTimeoutMs: 30000 };
const body = { model: 'm', messages: Array.from({ length: 95 }, () => [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }]).flat() };
const ctx = { model: 'm', protocol: 'chat', path: '/v1/chat/completions', options };

test('immediate post-call cancellation never launches transport or leaks an unhandled rejection', async () => {
  let started = 0;
  const hook = createHook({ env: { KEY: 'fixture' }, fetch: async () => { started++; throw Error('must not run'); } });
  const c = new AbortController();
  const call = hook(body, { ...ctx, signal: c.signal });
  c.abort();
  assert.equal(await call, undefined);
  await new Promise(r => setImmediate(r));
  assert.equal(started, 0);
});

test('failed HTTP responses cancel unread streams before freeing request capacity', async () => {
  let cancelled = 0;
  const hook = createHook({ env: { KEY: 'fixture' }, timeoutMs: 15, fetch: async () => new Response(new ReadableStream({ cancel() { cancelled++; } }), { status: 500 }) });
  for (let n = 0; n < 12; n++) assert.equal(await hook(body, ctx), undefined);
  assert.equal(cancelled, 12);
});

test('anonymous calls count toward the eight-job bound and capacity returns after abort', async () => {
  let started = 0;
  const hook = createHook({ env: { KEY: 'fixture' }, timeoutMs: 1000, fetch: async (_url, { signal }) => { started++; return new Promise((_r, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })); } });
  const controllers = Array.from({ length: 9 }, () => new AbortController());
  const calls = controllers.map(c => hook(body, { ...ctx, signal: c.signal }));
  await new Promise(r => setImmediate(r));
  controllers.forEach(c => c.abort()); await Promise.all(calls);
  assert.equal(started, 8);
  await new Promise(r => setImmediate(r));
  const c = new AbortController(); const call = hook(body, { ...ctx, signal: c.signal });
  await new Promise(r => setImmediate(r)); c.abort(); await call; assert.equal(started, 9);
});
