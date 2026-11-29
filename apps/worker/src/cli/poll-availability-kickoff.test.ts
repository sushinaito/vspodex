/**
 * How the poll tick drives the members-only availability lane (contract-pr1 §2.3,
 * poll.ts). The lane owns its own boot delay, single flight and deadline; the tick
 * only arms it once, asks whether it is due, starts it in the background and pushes
 * a `streams` revalidation when the lane changed rows (from any mode, the daily job
 * included). Failure modes: a lane failure must never fail the tick, and the
 * PostgreSQL backend must never reach a lane.
 */
import { afterEach, expect, it, vi } from 'vitest';

const stubs = vi.hoisted(() => ({ labels: [] as string[], pushes: [] as string[][], errors: [] as unknown[][] }));
vi.mock('../lib/poll-runtime', () => ({ assertNativePollRuntime: vi.fn() }));
vi.mock('../lib/youtube-quota-runtime', () => ({ installWorkerYouTubeQuotaRuntime: vi.fn() }));
vi.mock('../lib/youtube-status', () => ({
  runYouTubeStatusLoop: (signal: AbortSignal) => new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true })),
}));
vi.mock('../lib/log', () => ({
  log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: (...args: unknown[]) => { stubs.errors.push(args); } },
  sleep: async () => undefined,
}));
vi.mock('../lib/revalidate', async importOriginal => ({
  ...await importOriginal<typeof import('../lib/revalidate')>(),
  pushRevalidate: async (tags: string[]) => { stubs.pushes.push(tags); },
}));
vi.mock('../lib/d1-transport-meter', async importOriginal => ({
  ...await importOriginal<typeof import('../lib/d1-transport-meter')>(),
  withD1Label: <T>(label: string, fn: () => T): T => { stubs.labels.push(label); return fn(); },
}));
// PostgreSQL: an empty WebSub inbox, an empty candidate pool, a throttled quota.
const pgChain = { from() { return pgChain; }, leftJoin() { return pgChain; }, where() { return pgChain; }, orderBy() { return pgChain; }, limit: async () => [] };
vi.mock('../lib/db', () => ({ db: () => ({ select: () => pgChain }) }));
vi.mock('../lib/poll-selection', () => ({ selectPollCandidates: async () => [] }));
vi.mock('../lib/reconcile-stale-scheduled', () => ({
  reconcileStaleScheduled: async () => ({ checked: 0, resolved: 0, hidden: 0, twitchSegmentsHidden: 0, youtubeNoshowsHidden: 0 }),
}));
vi.mock('../lib/quota', async importOriginal => ({
  ...await importOriginal<typeof import('../lib/quota')>(),
  getQuotaSnapshot: async () => throttled(),
}));

import { runPoll } from './poll';

function throttled() {
  return { unitsUsed: 0, backgroundUnitsUsed: 0, backgroundLimit: 50_680, limit: 60_000, pct: 0, mode: 'stop' as const,
    fetchedAt: Date.now(), usageDate: '2000-01-01' };
}
function lane(over: Record<string, unknown> = {}) {
  return {
    armEventRuns: vi.fn(), isEventRunDue: vi.fn(() => false), runEventIfDue: vi.fn(async (_signal: AbortSignal) => null),
    run: vi.fn(), runDaily: vi.fn(), takeChanged: vi.fn(() => 0), dailyJobState: vi.fn(), ...over,
  };
}
function archiveLane(over: Record<string, unknown> = {}) {
  return {
    armEventRuns: vi.fn(), isEventRunDue: vi.fn(() => false), runEventIfDue: vi.fn(async (_signal: AbortSignal) => null),
    runDaily: vi.fn(), takeChanged: vi.fn(() => 0), ...over,
  };
}
function nativeRuntime(availability: ReturnType<typeof lane>, archiveAvailability: ReturnType<typeof archiveLane> = archiveLane()) {
  return {
    storage: 'd1',
    poll: { openTick: async () => ({ drained: { nudged: 0, settled: 0 }, pool: [] }), quotaSnapshot: async () => throttled() },
    classifier: { drainDemandWrites: async () => {} },
    // The stale-scheduled sweep is inert under a 'stop' quota.
    repair: { retire: async () => ({ twitchSegmentsHidden: 0, youtubeNoshowsHidden: 0 }), quotaSnapshot: async () => throttled() },
    status: {},
    quota: { drain: async () => {} },
    availability,
    archiveAvailability,
  };
}
/** Run `ticks` poll ticks, then stop; returns what each tick reported to the watchdog. */
async function ticks(runtime: unknown, count: number) {
  const ctrl = new AbortController();
  const finished: unknown[][] = [];
  await runPoll({ signal: ctrl.signal, runtime, observer: {
    tickStarted() {}, phaseChanged() {},
    tickFinished(...args: unknown[]) { finished.push(args); if (finished.length >= count) ctrl.abort(); },
  } } as never);
  return finished;
}

afterEach(() => {
  stubs.labels.length = 0; stubs.pushes.length = 0; stubs.errors.length = 0;
  vi.unstubAllEnvs();
});

it('arms the lane once per loop start and asks it every tick', async () => {
  vi.stubEnv('STREAM_CLASSIFY_ENABLED', 'false');
  const availability = lane();
  expect(await ticks(nativeRuntime(availability), 3)).toEqual([[true, undefined], [true, undefined], [true, undefined]]);
  expect(availability.armEventRuns).toHaveBeenCalledTimes(1);
  expect(availability.takeChanged).toHaveBeenCalledTimes(3);
  expect(availability.isEventRunDue).toHaveBeenCalledTimes(3);
  expect(availability.runEventIfDue).not.toHaveBeenCalled();
});

it('pushes the streams revalidation when the lane changed rows', async () => {
  vi.stubEnv('STREAM_CLASSIFY_ENABLED', 'false');
  const availability = lane({ takeChanged: vi.fn().mockReturnValueOnce(2).mockReturnValue(0) });
  await ticks(nativeRuntime(availability), 2);
  expect(stubs.pushes).toEqual([['streams', 'list-all-channels']]);
});

it('starts a due run in the background under the availability label', async () => {
  vi.stubEnv('STREAM_CLASSIFY_ENABLED', 'false');
  const availability = lane({ isEventRunDue: vi.fn().mockReturnValueOnce(true).mockReturnValue(false) });
  expect(await ticks(nativeRuntime(availability), 2)).toEqual([[true, undefined], [true, undefined]]);
  expect(availability.runEventIfDue).toHaveBeenCalledTimes(1);
  expect(availability.runEventIfDue.mock.calls[0]![0]).toBeInstanceOf(AbortSignal);
  expect(stubs.labels).toContain('availability');
});

it('a rejected or throwing lane does not fail the tick', async () => {
  vi.stubEnv('STREAM_CLASSIFY_ENABLED', 'false');
  const rejecting = lane({ isEventRunDue: vi.fn(() => true), runEventIfDue: vi.fn(async () => { throw new Error('lane bug'); }) });
  expect(await ticks(nativeRuntime(rejecting), 2)).toEqual([[true, undefined], [true, undefined]]);
  expect(stubs.errors.some(([msg]) => msg === 'poll: availability run failed')).toBe(true);
  const throwing = lane({ takeChanged: vi.fn(() => { throw new Error('sync bug'); }) });
  expect(await ticks(nativeRuntime(throwing), 1)).toEqual([[true, undefined]]);
});

it('PostgreSQL never schedules the lane', async () => {
  vi.stubEnv('STREAM_CLASSIFY_ENABLED', 'false');
  expect(await ticks(undefined, 2)).toEqual([[true, undefined], [true, undefined]]);
  expect(stubs.labels).not.toContain('availability');
  expect(stubs.labels).not.toContain('archive-availability');
  expect(stubs.pushes).toEqual([]);
});

// The archive-availability lane (pr2-plan.md) is driven the same way, beside the members lane: armed once per loop
// start, asked every tick, started in the background under its own D1 label, and never able to fail the tick.
it('arms the archive lane once per loop start, asks it every tick, and starts a due run under its own label', async () => {
  vi.stubEnv('STREAM_CLASSIFY_ENABLED', 'false');
  const archive = archiveLane({ isEventRunDue: vi.fn().mockReturnValueOnce(true).mockReturnValue(false) });
  expect(await ticks(nativeRuntime(lane(), archive), 3)).toEqual([[true, undefined], [true, undefined], [true, undefined]]);
  expect(archive.armEventRuns).toHaveBeenCalledTimes(1);
  expect(archive.takeChanged).toHaveBeenCalledTimes(3);
  expect(archive.isEventRunDue).toHaveBeenCalledTimes(3);
  expect(archive.runEventIfDue).toHaveBeenCalledTimes(1);
  expect(archive.runEventIfDue.mock.calls[0]![0]).toBeInstanceOf(AbortSignal);
  expect(stubs.labels).toContain('archive-availability');
});

it('pushes the streams revalidation when the archive lane changed rows', async () => {
  vi.stubEnv('STREAM_CLASSIFY_ENABLED', 'false');
  const archive = archiveLane({ takeChanged: vi.fn().mockReturnValueOnce(3).mockReturnValue(0) });
  await ticks(nativeRuntime(lane(), archive), 2);
  expect(stubs.pushes).toEqual([['streams', 'list-all-channels']]);
});

it('a rejected or throwing archive lane does not fail the tick', async () => {
  vi.stubEnv('STREAM_CLASSIFY_ENABLED', 'false');
  const rejecting = archiveLane({ isEventRunDue: vi.fn(() => true), runEventIfDue: vi.fn(async () => { throw new Error('lane bug'); }) });
  expect(await ticks(nativeRuntime(lane(), rejecting), 2)).toEqual([[true, undefined], [true, undefined]]);
  expect(stubs.errors.some(([msg]) => msg === 'poll: archive availability run failed')).toBe(true);
  const throwing = archiveLane({ takeChanged: vi.fn(() => { throw new Error('sync bug'); }) });
  expect(await ticks(nativeRuntime(lane(), throwing), 1)).toEqual([[true, undefined]]);
});
