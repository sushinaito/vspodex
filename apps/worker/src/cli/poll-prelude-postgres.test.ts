/**
 * Poll-tick prelude (R4) is native-only. A PostgreSQL tick keeps its three
 * separate steps in the same order: the WebSub drain, the quota snapshot and
 * selectPollCandidates. It never opens a native prelude.
 */
import { afterEach, expect, it, vi } from 'vitest';

const stubs = vi.hoisted(() => ({ order: [] as string[], prelude: vi.fn(), pick: vi.fn() }));
// Any drizzle chain resolves to no rows; the first call records which step ran.
function chain(): unknown {
  return new Proxy(() => undefined, {
    get: (_target, prop) => prop === 'then' ? (resolve: (rows: unknown[]) => void) => resolve([]) : () => chain(),
  });
}
vi.mock('../lib/db', () => ({ db: () => ({
  select: () => { stubs.order.push('drain'); return chain(); },
  update: () => { stubs.order.push('update'); return chain(); },
}) }));
vi.mock('../lib/quota', async (original) => ({
  ...(await original<typeof import('../lib/quota')>()),
  getQuotaSnapshot: async () => {
    stubs.order.push('quota');
    return { unitsUsed: 0, backgroundUnitsUsed: 0, backgroundLimit: 50_000, limit: 60_000, pct: 0, mode: 'normal', fetchedAt: Date.now(), usageDate: '2026-10-03' };
  },
}));
vi.mock('../lib/poll-selection', () => ({ selectPollCandidates: async () => { stubs.order.push('select'); return []; } }));
vi.mock('@tsukimi/db/d1', async (original) => ({
  ...(await original<typeof import('@tsukimi/db/d1')>()),
  openPollTick: stubs.prelude,
  pickPollCandidates: stubs.pick,
}));
vi.mock('../lib/youtube-status', () => ({
  runYouTubeStatusLoop: (signal: AbortSignal) => new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true })),
}));
vi.mock('../lib/reconcile-stale-scheduled', () => ({
  reconcileStaleScheduled: async () => { stubs.order.push('stale-sweep'); return { resolved: 0, hidden: 0, twitchSegmentsHidden: 0, youtubeNoshowsHidden: 0 }; },
}));
vi.mock('../lib/revalidate', async (original) => ({ ...(await original<typeof import('../lib/revalidate')>()), pushRevalidate: vi.fn() }));
vi.mock('../lib/log', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }, sleep: async () => undefined }));

import { runPoll } from './poll';

afterEach(() => { vi.unstubAllEnvs(); });

it('a PostgreSQL tick drains, reads the quota and selects separately, and never opens a native prelude', async () => {
  vi.stubEnv('STREAM_CLASSIFY_ENABLED', 'false');
  const ctrl = new AbortController();
  const phases: string[] = [];
  let ticks = 0;
  await runPoll({ signal: ctrl.signal, observer: {
    tickStarted() { ticks++; },
    phaseChanged(phase: string) { phases.push(phase); },
    tickFinished(succeeded: boolean) { expect(succeeded).toBe(true); if (ticks === 2) ctrl.abort(); },
  } as never });
  expect(stubs.order.filter(step => step !== 'stale-sweep')).toEqual(['drain', 'quota', 'select', 'drain', 'quota', 'select']);
  expect(phases.slice(0, 3)).toEqual(['drain-websub', 'poll-batch', 'classify-dispatch']);
  expect(stubs.prelude).not.toHaveBeenCalled();
  expect(stubs.pick).not.toHaveBeenCalled();
});
