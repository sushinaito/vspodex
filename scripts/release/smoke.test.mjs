import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeProbe } from './smoke.mjs';

test('network failures consume the request budget and redirects are never followed', async () => {
  let calls = 0;
  const { probe, usage } = makeProbe({ maxRequests: 1, fetchImpl: async (_url, options) => {
    calls++; assert.equal(options.redirect, 'manual'); throw new Error('offline');
  } });
  await assert.rejects(probe('https://example.test'), /offline/);
  await assert.rejects(probe('https://example.test'), /budget exhausted/);
  assert.equal(calls, 1); assert.equal(usage.requests, 1);
});

test('streamed overflow cancels the response and blocks more requests', async () => {
  let canceled = false;
  const { probe, usage } = makeProbe({ maxBytes: 8, perResponseBytes: 8, fetchImpl: async () => new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(9)); }, cancel() { canceled = true; },
  })) });
  await assert.rejects(probe('https://example.test'), /byte limit/);
  assert.equal(canceled, true); assert.equal(usage.bytes, 9);
  await assert.rejects(probe('https://example.test'), /budget exhausted/);
});

test('rejects HTML errors disguised as HTTP 200, Auth restrictions and degraded chat', async () => {
  for (const [response, kind, pattern] of [
    [new Response('<title>Oops</title>Application error: a server-side exception', { headers: { 'content-type': 'text/html' } }), 'html', /rendered HTML/],
    [new Response('{}', { status: 402 }), 'auth', /received 402/],
    [Response.json({ ok: true, ready: false, chat: { state: 'degraded' } }), 'ready', /not ready/],
  ]) await assert.rejects(makeProbe({ fetchImpl: async () => response }).probe('https://example.test', { kind }), pattern);
});
