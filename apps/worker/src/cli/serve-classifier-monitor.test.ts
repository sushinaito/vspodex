/**
 * Failure modes verified by this regression test:
 * 1. On native D1 (`runServe({ runtime })`), `runPoll` previously created a
 *    private `createClassifierDispatch()` disconnected from the legacy PG
 *    singleton that `/monitor` read, leaving `classifier.started === 0` forever.
 * 2. When every candidate in a tick failed without throwing (e.g. Nov 18–20
 *    HTTP 402 prepayment depletion), `/monitor` hid the outage because it lacked
 *    outcome counters (`classified`, `streamsSkipped`, `consecutiveFailedTicks`,
 *    `lastFailureAt`) and active model pause/exhaustion maps (`pausedModels`,
 *    `exhaustedModels`).
 * 3. `/monitor` must remain strictly in-memory (0 D1/DB queries).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { NativeWorkerRuntime } from '../lib/d1-worker-runtime';

const mocks = vi.hoisted(() => ({
  handler: null as null | ((req: IncomingMessage, res: ServerResponse) => Promise<void>),
  classifyTick: vi.fn(),
  openTick: vi.fn(),
  quotaSnapshot: vi.fn(),
  db: vi.fn(),
}));

vi.mock('node:http', () => ({
  default: {
    createServer: (handler: typeof mocks.handler) => {
      mocks.handler = handler;
      return {
        on: vi.fn(),
        once: vi.fn(),
        removeListener: vi.fn(),
        listen: (_port: number, _host: string, ready: () => void) => ready(),
        close: (closed: () => void) => closed(),
      };
    },
  },
}));
vi.mock('../lib/db', () => ({ db: mocks.db, workerDatabaseStatus: () => ({ schemaCompatible: true }) }));
vi.mock('../lib/poll-runtime', () => ({ assertNativePollRuntime: vi.fn() }));
vi.mock('../lib/d1-worker-runtime', () => ({ assertNativeWorkerRuntime: vi.fn() }));
vi.mock('../lib/youtube-quota-runtime', () => ({ installWorkerYouTubeQuotaRuntime: vi.fn() }));
vi.mock('../lib/youtube-status', () => ({
  runYouTubeStatusLoop: (signal: AbortSignal) => new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true })),
  youtubeStatusHealth: () => ({ mode: 'fallback', degraded: false, alertable: false, transportUnhealthy: null }),
}));
vi.mock('../lib/chat/runner', () => ({
  runChatReconcileLoop: ({ signal }: { signal: AbortSignal }) => new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true })),
}));
vi.mock('../lib/classify/tick', () => ({
  classifyStreamsTick: mocks.classifyTick,
  refreshCollaboratorMaintenance: vi.fn(async () => undefined),
}));
vi.mock('../lib/link-reverse-mentions', () => ({ linkReverseMentions: vi.fn(async () => undefined) }));
vi.mock('../lib/reconcile-stale-scheduled', () => ({
  reconcileStaleScheduled: vi.fn(async () => ({ resolved: 0, hidden: 0, twitchSegmentsHidden: 0, youtubeNoshowsHidden: 0 })),
}));
vi.mock('../lib/poll-heartbeat', () => ({ startPollHeartbeat: () => vi.fn() }));
vi.mock('../lib/poll-monitor', () => ({
  createPollMonitor: () => ({
    tickStarted: vi.fn(),
    phaseChanged: vi.fn(),
    tickFinished: vi.fn(),
    snapshot: () => ({ ok: true, staleAfterMs: 240_000, lastSuccessfulTickAtMs: null, successfulTickAgeMs: null }),
  }),
  createPollWatchdog: () => vi.fn(),
  WATCHDOG_MAX_DEFERRAL_MS: 1_800_000,
}));
vi.mock('../lib/run-periodic', () => ({ runPeriodic: () => vi.fn() }));
vi.mock('../lib/log', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  sleep: (_ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    signal?.addEventListener('abort', () => resolve(), { once: true });
  }),
}));

import { runServe } from './serve';
import { classifierDispatch } from '../lib/classify/dispatch';
import { modelExhaustionRegistry } from '../lib/model-exhaustion';
import { classifyStreamWithLLM, resetModelPauses } from '../lib/llm-classify-stream';

async function probe(path: string) {
  const writeHead = vi.fn();
  const end = vi.fn();
  await mocks.handler!(
    { method: 'GET', url: path, headers: { host: 'localhost' } } as IncomingMessage,
    { writeHead, end } as unknown as ServerResponse,
  );
  return { status: writeHead.mock.calls[0]![0], body: JSON.parse(end.mock.calls[0]![0]) };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse('2026-11-22T12:00:00.000Z'));
  vi.resetAllMocks();
  resetModelPauses();
  modelExhaustionRegistry.clear();
  vi.stubEnv('ENABLE_CHAT_INGEST', 'false');
  vi.stubEnv('STREAM_CLASSIFY_ENABLED', 'true');
  vi.stubEnv('EXTERNAL_LIVE_PAGES_ENABLED', '1');
  vi.stubEnv('CLAUDE_API_KEY', '');
  vi.stubEnv('GEMINI_API_KEY', '');
  mocks.openTick.mockResolvedValue({ drained: { nudged: 0, settled: 0 }, pool: [] });
  mocks.quotaSnapshot.mockResolvedValue({ mode: 'normal', unitsUsed: 0, dailyLimit: 60_000 });
});

afterEach(() => {
  resetModelPauses();
  modelExhaustionRegistry.clear();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('/monitor classifier reporting on D1', () => {
  it('reports live D1 classifier dispatch counts, failure streaks, and paused/exhausted models without querying D1', async () => {
    const emptyTick = {
      picked: 5,
      classified: 0,
      skipped: 5,
      // Nov 18 shape after the account pause: both models paused by billing, batch deferred.
      deferred: 0,
      deferredByFailure: 5,
      blocked: 0,
      collaboratorsLinked: 0,
      collaboratorsPending: 0,
      externalStreamersDiscovered: 0,
      externalCollaboratorsLinked: 0,
      eventsCreated: 0,
      eventsJoined: 0,
      sweepGrouped: 0,
      reverseMentionsLinked: 0,
      reverseMentionsUnlinked: 0,
      reverseMentionEventsAttached: 0,
      externalStreamsRefreshAttempted: 0,
      externalStreamsRefreshed: 0,
    };
    mocks.classifyTick.mockResolvedValueOnce(emptyTick);

    // Simulate a real 402 billing pause on Claude Haiku + daily exhaustion on Gemini.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { message: 'credit balance is too low' } }), { status: 400 })));
    await classifyStreamWithLLM(
      {
        title: 'Apex',
        description: '',
        gameNameRaw: null,
        scheduledStartAt: null,
        hostChannelId: 'ch-1',
        hostDisplayName: 'Host',
        roster: [],
        externals: [],
      },
      {
        claudeApiKey: 'test-key',
        model: 'claude-haiku-5-5',
        admitRequest: async () => ({ admitted: true }),
      },
    );
    modelExhaustionRegistry.markExhausted('gemini-3.5-flash-lite', Date.now());

    const legacyBefore = classifierDispatch.snapshot().started;
    const runtime = {
      storage: 'd1',
      initialize: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      relinquishCorrectionsWriter: vi.fn(async () => true),
      databaseStatus: () => ({ storage: 'd1', schemaCompatible: true }),
      databaseReachable: async () => true,
      reviewerStatus: () => ({ writes: 'off', ready: false }),
      chat: { storage: 'd1', quarantineStatus: () => ({ open: 0, held: 0, countedAt: null }) },
      poll: {
        storage: 'd1',
        poll: { openTick: mocks.openTick, quotaSnapshot: mocks.quotaSnapshot },
        classifier: { classifierStorage: 'd1', drainDemandWrites: vi.fn(async () => undefined) },
        repair: {},
        status: {},
        quota: { drain: vi.fn(async () => undefined) },
      },
    } as unknown as NativeWorkerRuntime;

    const ctrl = new AbortController();
    const running = runServe({ signal: ctrl.signal, runtime, onFatal: () => { throw new Error('unexpected fatal'); } });
    try {
      // Advance past serve's 10s STARTUP_DELAY_MS so real runPoll runs its first D1 tick.
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.advanceTimersByTimeAsync(0);

      expect(mocks.classifyTick).toHaveBeenCalledTimes(1);
      const openTickCallsBeforeMonitor = mocks.openTick.mock.calls.length;

      const mon = await probe('/monitor');
      expect(mon.status).toBe(200);
      expect(mon.body.classifier).toMatchObject({
        running: false,
        started: 1,
        classified: 0,
        streamsSkipped: 5,
        consecutiveFailedTicks: 1,
        deferredTicks: 0,
        // CLAUDE_API_KEY is unset here, so the default Claude primary cannot run.
        configured: false,
        lastClassifiedAt: null,
        lastFailureAt: new Date(Date.now()).toISOString(),
        pausedModels: { 'claude-haiku-5-5': expect.any(String) },
        exhaustedModels: { 'gemini-3.5-flash-lite': expect.any(String) },
      });
      // A classifier failure streak is reported, never a liveness failure.
      const health = await probe('/health');
      expect(health.status).toBe(200);
      expect(health.body.classifier).toMatchObject({ consecutiveFailedTicks: 1 });
      vi.stubEnv('CLAUDE_API_KEY', 'test-key');
      expect((await probe('/monitor')).body.classifier.configured).toBe(true);
      vi.stubEnv('STREAM_CLASSIFY_ENABLED', 'false');
      expect((await probe('/monitor')).body.classifier.configured).toBe(false);
      // Legacy PostgreSQL dispatch singleton must remain untouched by native D1 ticks.
      expect(classifierDispatch.snapshot().started).toBe(legacyBefore);
      // /monitor must not query D1 or Postgres.
      expect(mocks.openTick).toHaveBeenCalledTimes(openTickCallsBeforeMonitor);
      expect(mocks.db).not.toHaveBeenCalled();
    } finally {
      ctrl.abort();
      await running;
    }
  });
});
