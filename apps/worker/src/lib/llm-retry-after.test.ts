import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyStreamWithLLM, type ClassifyStreamArgs } from './llm-classify-stream';
import { modelExhaustionRegistry } from './model-exhaustion';
const args: ClassifyStreamArgs = {
  title: 'x',
  description: null,
  gameNameRaw: null,
  scheduledStartAt: null,
  hostChannelId: 'host',
  hostDisplayName: 'Host',
  roster: [],
};
const limited = (seconds: number) =>
  new Response(JSON.stringify({ error: { details: [{ retryDelay: `${seconds}s` }] } }), {
    status: 429,
  });
const ok = () =>
  new Response(
    JSON.stringify({
      candidates: [
        {
          content: {
            parts: [
              {
                text: JSON.stringify({
                  streamType: 'chat',
                  game: { canonicalName: null, confidence: 0 },
                  collaborators: [],
                  overallConfidence: 0.9,
                  reasoning: 'ok',
                }),
              },
            ],
          },
        },
      ],
    }),
  );
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('real classifier provider backoff', () => {
  it('admits every retry and fallback separately, and sends no denied request', async () => {
    const calls: string[] = [];
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response('busy', { status: 503 }))
      .mockResolvedValueOnce(ok());
    vi.stubGlobal('fetch', fetch);
    const pending = classifyStreamWithLLM(args, {
      apiKey: 'test', model: 'admission-primary', fallbackModel: 'admission-fallback',
      admitRequest: async (model) => {
        calls.push(model);
        return calls.filter((m) => m === model).length > 1
          ? { admitted: false as const, reason: 'daily_budget' as const, retryAt: Date.now() + 3600000 }
          : { admitted: true as const };
      },
    });
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({ usedModel: 'admission-fallback' });
    expect(calls).toEqual(['admission-primary', 'admission-primary', 'admission-fallback']);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('waits the requested 23 seconds before retrying within the original deadline', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(limited(23)).mockResolvedValueOnce(ok());
    vi.stubGlobal('fetch', fetch);
    const pending = classifyStreamWithLLM(args, {
      admitRequest: async () => ({ admitted: true as const }), apiKey: 'test',
      model: 'retry-23',
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(22999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({ usedModel: 'retry-23' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('defers a 56-second wait beyond a 30-second deadline and blocks other rows until recovery', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(limited(56)).mockResolvedValueOnce(ok());
    vi.stubGlobal('fetch', fetch);
    const opts = { admitRequest: async () => ({ admitted: true as const }), apiKey: 'test', model: 'retry-56', timeoutMs: 30000 };
    const first = await classifyStreamWithLLM(args, opts);
    expect(first).toMatchObject({
      result: null,
      blocked: false,
      retryAt: expect.any(Number),
    });
    await classifyStreamWithLLM(args, opts);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(56000);
    expect(await classifyStreamWithLLM(args, opts)).toMatchObject({
      usedModel: 'retry-56',
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('cancels the provider wait without sending another request', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(limited(23));
    vi.stubGlobal('fetch', fetch);
    const controller = new AbortController();
    const pending = classifyStreamWithLLM(args, {
      admitRequest: async () => ({ admitted: true as const }), apiKey: 'test',
      model: 'retry-abort',
      signal: controller.signal,
    });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    expect((await pending).result).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('retains the three-attempt ceiling for transient errors without hints', async () => {
    const fetch = vi.fn(async () => new Response('busy', { status: 503 }));
    vi.stubGlobal('fetch', fetch);
    const pending = classifyStreamWithLLM(args, {
      admitRequest: async () => ({ admitted: true as const }), apiKey: 'test',
      model: 'retry-three',
    });
    await vi.runAllTimersAsync();
    expect((await pending).result).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});


it('generic quota 429 honors RetryInfo and recovers without a daily mark', async () => {
  const model = 'ambiguous-quota-with-retry';
  const fetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ error: {
    status: 'RESOURCE_EXHAUSTED', message: 'You exceeded your current quota',
    details: [
      { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaMetric: 'generate_requests_per_model' }] },
      { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '23s' },
    ],
  } }), { status: 429 })).mockResolvedValueOnce(ok());
  vi.stubGlobal('fetch', fetch);
  const pending = classifyStreamWithLLM(args, {
    admitRequest: async () => ({ admitted: true as const }), apiKey: 'test', model,
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(modelExhaustionRegistry.isExhausted(model)).toBe(false);
  await vi.advanceTimersByTimeAsync(22999);
  expect(fetch).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(await pending).toMatchObject({ usedModel: model });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(modelExhaustionRegistry.isExhausted(model)).toBe(false);
});
