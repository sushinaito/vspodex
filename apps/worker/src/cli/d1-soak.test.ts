/**
 * d1-soak (plan section 6C): the producers serve runs, at serve's intervals,
 * against staging D1 only. Arguments and environment are refused before any
 * router, backend or adapter exists; the mirror loads before any producer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativeWorkerRuntime } from '../lib/d1-worker-runtime';

const mocks = vi.hoisted(() => ({
  order: [] as string[],
  periodic: [] as Array<{ label: string; intervalMs: number; firstRunDelayMs?: number; enabled?: () => boolean; signal?: AbortSignal; run: () => Promise<unknown> }>,
  poll: vi.fn(),
  externalLive: vi.fn(async () => undefined),
}));
vi.mock('./poll', () => ({ runPoll: mocks.poll }));
vi.mock('./sweep-clips', () => ({ runSweepClips: vi.fn(async () => { mocks.order.push('clip sweep'); }) }));
vi.mock('../lib/clip/push-drain', () => ({ drainClipPushes: vi.fn(async () => ({ events: 0 })) }));
vi.mock('../lib/discord-notify', () => ({ drainNotifications: vi.fn(async () => ({ sent: 0, skipped: 0, failed: 0, retryable: 0 })) }));
vi.mock('../lib/external-live-drain', () => ({ drainExternalLiveYoutube: mocks.externalLive, drainExternalLiveTwitch: mocks.externalLive }));
vi.mock('../lib/run-periodic', () => ({ runPeriodic: (run: () => Promise<unknown>, options: { label: string; intervalMs: number }) => {
  mocks.order.push('periodic:' + options.label); mocks.periodic.push({ ...options, run }); return vi.fn(); } }));
vi.mock('../lib/d1-worker-runtime', () => ({ assertNativeWorkerRuntime: (runtime: { storage?: string }) => {
  if (runtime?.storage !== 'd1') throw new Error('A complete native worker runtime is required'); } }));
vi.mock('../lib/youtube-quota-runtime', () => ({ installWorkerYouTubeQuotaRuntime: vi.fn() }));
vi.mock('./serve', () => ({ serveCadence: { clipSweepMs: 1_800_000, clipSweepFirstRunMs: 30_000, clipPushMs: 30_000, notifyMs: 30_000 } }));
vi.mock('../lib/log', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { parseD1SoakArgs, prepareD1Soak, runD1Soak, SOAK_MAX_MINUTES } from './d1-soak';
import { SOAK_D1_URL, SOAK_YOUTUBE_KEY } from '../lib/soak/provider-router';

const clean = () => ({ WORKER_DATABASE_BACKEND: 'd1', D1_WORKER_URL: SOAK_D1_URL, D1_WORKER_NAMESPACE: 'vspodex-staging-app-v1',
  D1_WORKER_SECRET: 'a'.repeat(64), D1_IMPORT_SNAPSHOT_ID: 'staging-1', STREAM_CLASSIFY_ENABLED: 'true', ENABLE_CHAT_INGEST: 'true' } as NodeJS.ProcessEnv);
const originalFetch = globalThis.fetch;
beforeEach(() => { mocks.order.length = 0; mocks.periodic.length = 0; mocks.poll.mockReset(); mocks.externalLive.mockClear(); });
afterEach(() => { globalThis.fetch = originalFetch; vi.useRealTimers(); });

describe('d1-soak arguments and preparation', () => {
  it('requires --minutes between 1 and the 360-minute hard cap', () => {
    expect(SOAK_MAX_MINUTES).toBe(360);
    expect(parseD1SoakArgs(['--minutes', '360'])).toEqual({ minutes: 360 });
    expect(parseD1SoakArgs(['--minutes', '1'])).toEqual({ minutes: 1 });
    for (const args of [[], ['--minutes'], ['--minutes', '0'], ['--minutes', '361'], ['--minutes', '1.5'], ['--minutes', 'abc'],
      ['--minutes', '10', '--minutes', '20'], ['--minutes', '10', '--extra'], ['10']]) {
      expect(() => parseD1SoakArgs(args), args.join(' ')).toThrow(/Usage/);
    }
  });

  it('refuses before installing anything, then routes fetch, sets a fake YouTube key and keeps the classifier and chat off', () => {
    const before = globalThis.fetch;
    for (const env of [{ ...clean(), D1_WORKER_URL: 'https://www.vspodex.app/api/internal/d1' }, { ...clean(), YOUTUBE_API_KEYS: 'real' }, { ...clean(), SENTRY_DSN: 'https://x@o.ingest.sentry.io/1' }] as NodeJS.ProcessEnv[]) {
      expect(() => prepareD1Soak(env, ['--minutes', '5'])).toThrow(/refuses|staging D1/);
      expect(globalThis.fetch).toBe(before);
      expect(env.YOUTUBE_API_KEYS === SOAK_YOUTUBE_KEY).toBe(false);
    }
    expect(() => prepareD1Soak(clean(), ['--minutes', '0'])).toThrow(/Usage/);
    expect(globalThis.fetch).toBe(before);
    const env = clean();
    const prepared = prepareD1Soak(env, ['--minutes', '5']);
    expect(prepared.minutes).toBe(5);
    expect(globalThis.fetch).toBe(prepared.router.fetch);
    expect(env).toMatchObject({ YOUTUBE_API_KEYS: SOAK_YOUTUBE_KEY, STREAM_CLASSIFY_ENABLED: 'false', ENABLE_CHAT_INGEST: 'false' });
    prepared.restore();
    expect(globalThis.fetch).toBe(before);
  });
});

describe('runD1Soak', () => {
  const runtime = (read = vi.fn(async () => { mocks.order.push('mirror'); return { channels: [], streams: [] }; })) => ({
    storage: 'd1', clips: {}, notifications: {},
    poll: { quota: { drain: vi.fn(async () => undefined) }, classifier: { drainDemandWrites: vi.fn(async () => undefined) } },
    commands: { soakMirror: { read } },
  }) as unknown as NativeWorkerRuntime;

  it('loads the mirror, then runs exactly serve\'s soak producers at serve\'s intervals until the deadline, and reports', async () => {
    vi.useFakeTimers();
    // The external-live lanes stay out even when enabled: the mirror cannot answer
    // external accounts, so every claim would be written back as unavailable.
    vi.stubEnv('EXTERNAL_LIVE_PAGES_ENABLED', '1');
    const router = { setMirror: vi.fn(() => { mocks.order.push('setMirror'); }), counts: () => ({ d1: 3, rss: 1, mirror: {}, refused: {} }), fetch: vi.fn() };
    mocks.poll.mockImplementation(({ signal }: { signal: AbortSignal }) => { mocks.order.push('poll'); return new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true })); });
    const native = runtime();
    const running = runD1Soak({ runtime: native, signal: new AbortController().signal, minutes: 2, router: router as never });
    await vi.advanceTimersByTimeAsync(0);
    // Nothing starts before the mirror is loaded.
    expect(mocks.order.slice(0, 2)).toEqual(['mirror', 'setMirror']);
    expect(mocks.order).toContain('poll');
    expect(mocks.periodic.map(p => [p.label, p.intervalMs, p.firstRunDelayMs ?? 0])).toEqual([
      ['clip sweep', 1_800_000, 30_000], ['clip push drain', 30_000, 0], ['notification drain', 30_000, 0],
    ]);
    for (const producer of mocks.periodic) await producer.run();
    expect(mocks.externalLive).not.toHaveBeenCalled();
    let done = false;
    void running.then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(119_000);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    const summary = await running;
    expect(mocks.periodic.every(p => p.signal?.aborted)).toBe(true);
    expect(summary).toMatchObject({ minutes: 2, router: { d1: 3, rss: 1 }, meter: { total: { requests: expect.any(Number) } } });
    expect((native.poll.quota.drain as ReturnType<typeof vi.fn>)).toHaveBeenCalled();
    expect(mocks.externalLive).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });

  it('refuses a PostgreSQL or incomplete runtime and loads nothing', async () => {
    const read = vi.fn();
    await expect(runD1Soak({ runtime: { ...runtime(read), storage: undefined } as never, signal: new AbortController().signal, minutes: 1, router: { setMirror: vi.fn(), counts: vi.fn() } as never }))
      .rejects.toThrow(/native/);
    expect(read).not.toHaveBeenCalled();
    expect(mocks.poll).not.toHaveBeenCalled();
  });
});
