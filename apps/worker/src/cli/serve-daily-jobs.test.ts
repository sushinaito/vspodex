/**
 * The two database maintenance jobs that used to be GitHub Actions crons
 * (prune-viewer-snapshots at 09:15 UTC, cleanup-phantom-collabs at 09:40 UTC)
 * run as daemon daily jobs on both backends, with the scheduled workflow's
 * exact effective options. Scheduling itself (slot claim, abort, failure hold)
 * is tickDailyJob's and is covered by the durable-schedule tests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativeWorkerRuntime } from '../lib/d1-worker-runtime';
import type { DailyJobSpec } from '../lib/durable-schedule';

const mocks = vi.hoisted(() => ({ execute: vi.fn(), retention: vi.fn(), hostTokens: vi.fn() }));
vi.mock('../lib/db', () => ({ db: () => ({ execute: mocks.execute }), workerDatabaseStatus: vi.fn() }));
vi.mock('../lib/log', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  sleep: () => Promise.resolve(),
}));
vi.mock('../lib/viewer-retention', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/viewer-retention')>()),
  runViewerRetention: mocks.retention,
}));
// The PostgreSQL loader uses the query builder, which the execute-only db stub
// above cannot serve; the decision helpers stay real.
vi.mock('../lib/link-reverse-mentions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/link-reverse-mentions')>()),
  loadHostTokens: mocks.hostTokens,
}));

import { dailyJobsFor } from './serve';

const ID = '00000000-0000-4000-8000-000000000001';
const TOTALS = { streams: 0, rolled: 0, buckets: 0, expiredRaw: 0, expiredRollups: 0, state: 'cycle_complete' };

function job(jobs: DailyJobSpec[], name: string): DailyJobSpec {
  const found = jobs.find((j) => j.name === name);
  if (!found) throw new Error(`daily job ${name} is not scheduled`);
  return found;
}

function operatorStore() {
  return {
    prune: vi.fn().mockResolvedValue({ tiered: true, totals: TOTALS }),
    spans: vi.fn(),
    writeSpan: vi.fn(),
  };
}

function phantomStore() {
  return {
    phantomCleanupStorage: 'd1' as const,
    regexCandidates: vi.fn().mockResolvedValue([]),
    regexTexts: vi.fn(),
    reverseCandidates: vi.fn().mockResolvedValue([
      { id: ID, streamId: 'stream', targetChannelId: 'host', matchedChannelId: 'mentioner', anchorEpoch: 1000 },
    ]),
    reverseSources: vi.fn(async (_anchors: unknown, visit: (rows: unknown[]) => void) => visit([])),
    hostTokens: vi.fn().mockResolvedValue([]),
    deletePhantoms: vi.fn().mockResolvedValue(1),
  };
}

function nativeRuntime(parts: { operators?: unknown; phantomCleanup?: unknown; availability?: unknown; archiveAvailability?: unknown } = {}) {
  return {
    operators: parts.operators ?? operatorStore(),
    commands: { phantomCleanup: parts.phantomCleanup ?? phantomStore() },
    poll: { availability: parts.availability ?? { runDaily: vi.fn() }, archiveAvailability: parts.archiveAvailability ?? { runDaily: vi.fn() } },
  } as unknown as NativeWorkerRuntime;
}

/** String chunks of a drizzle `sql` template (parameters omitted). */
function sqlText(query: unknown): string {
  const out: string[] = [];
  const visit = (node: unknown): void => {
    if (node == null) return;
    if (typeof node === 'string') return void out.push(node);
    if (Array.isArray(node)) return node.forEach(visit);
    if (typeof node === 'object') {
      const obj = node as Record<string, unknown>;
      if (Array.isArray(obj.value)) for (const v of obj.value) if (typeof v === 'string') out.push(v);
      if (Array.isArray(obj.queryChunks)) visit(obj.queryChunks);
    }
  };
  visit(query);
  return out.join('');
}

const savedArgv = process.argv;
beforeEach(() => {
  vi.resetAllMocks();
  // The daemon's own argv: the cleanup CLI would read this as the regex lane.
  process.argv = ['node', 'dist/index.js', 'serve'];
  // Render today: neither variable is set.
  vi.stubEnv('VIEWER_SNAPSHOT_RETENTION_DAYS', undefined);
  vi.stubEnv('VIEWER_SNAPSHOT_ROLLUP_ENABLED', undefined);
});
afterEach(() => {
  process.argv = savedArgv;
  vi.unstubAllEnvs();
});

describe('database maintenance daily jobs', () => {
  it('are scheduled on both backends at the slots the GitHub crons used', () => {
    for (const jobs of [dailyJobsFor(), dailyJobsFor(nativeRuntime())]) {
      expect(job(jobs, 'prune-viewer-snapshots').atUtc).toEqual({ hour: 9, minute: 15 });
      expect(job(jobs, 'cleanup-phantom-collabs').atUtc).toEqual({ hour: 9, minute: 40 });
    }
  });

  describe('prune-viewer-snapshots', () => {
    it('PostgreSQL: 180-day default, rollups only when the flag is exactly 1', async () => {
      mocks.execute.mockResolvedValue([{ available: true }]);
      mocks.retention.mockResolvedValue(TOTALS);
      const signal = new AbortController().signal;
      const run = () => job(dailyJobsFor(), 'prune-viewer-snapshots').run({ signal });

      await run();
      expect(mocks.retention).toHaveBeenLastCalledWith(expect.anything(), 180, signal, Date.now, false);
      vi.stubEnv('VIEWER_SNAPSHOT_RETENTION_DAYS', '');
      vi.stubEnv('VIEWER_SNAPSHOT_ROLLUP_ENABLED', '');
      await run();
      expect(mocks.retention).toHaveBeenLastCalledWith(expect.anything(), 180, signal, Date.now, false);
      vi.stubEnv('VIEWER_SNAPSHOT_RETENTION_DAYS', '90');
      vi.stubEnv('VIEWER_SNAPSHOT_ROLLUP_ENABLED', '1');
      await run();
      expect(mocks.retention).toHaveBeenLastCalledWith(expect.anything(), 90, signal, Date.now, true);
      vi.stubEnv('VIEWER_SNAPSHOT_ROLLUP_ENABLED', 'true');
      await run();
      expect(mocks.retention).toHaveBeenLastCalledWith(expect.anything(), 90, signal, Date.now, false);
    });

    it('native: the operators store gets the same window and flag; PostgreSQL is never reached', async () => {
      const operators = operatorStore();
      const signal = new AbortController().signal;
      const run = () => job(dailyJobsFor(nativeRuntime({ operators })), 'prune-viewer-snapshots').run({ signal });

      await run();
      expect(operators.prune).toHaveBeenLastCalledWith(180, signal, false);
      vi.stubEnv('VIEWER_SNAPSHOT_RETENTION_DAYS', '45');
      vi.stubEnv('VIEWER_SNAPSHOT_ROLLUP_ENABLED', '1');
      await run();
      expect(operators.prune).toHaveBeenLastCalledWith(45, signal, true);
      expect(mocks.execute).not.toHaveBeenCalled();
    });

    it('an invalid window fails the run without touching the store or the daemon exit code', async () => {
      vi.stubEnv('VIEWER_SNAPSHOT_RETENTION_DAYS', 'abc');
      const operators = operatorStore();
      const before = process.exitCode;
      for (const jobs of [dailyJobsFor(), dailyJobsFor(nativeRuntime({ operators }))]) {
        await expect(
          job(jobs, 'prune-viewer-snapshots').run({ signal: new AbortController().signal }),
        ).rejects.toThrow(/retention/);
      }
      expect(process.exitCode).toBe(before);
      expect(operators.prune).not.toHaveBeenCalled();
      expect(mocks.execute).not.toHaveBeenCalled();
    });
  });

  describe('cleanup-phantom-collabs', () => {
    it('PostgreSQL: the ended-stream reverse-mention lane, deleting, with no limit', async () => {
      mocks.hostTokens.mockResolvedValue([]);
      mocks.execute
        .mockResolvedValueOnce([
          { id: ID, stream_id: 'stream', target_channel_id: 'host', matched_channel_id: 'mentioner', anchor_epoch: 1000 },
        ])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: ID }]);

      await job(dailyJobsFor(), 'cleanup-phantom-collabs').run({ signal: new AbortController().signal });

      const statements = mocks.execute.mock.calls.map(([query]) => sqlText(query));
      expect(statements).toHaveLength(3);
      expect(statements[0]).toMatch(/s\.status = 'ended'/);
      expect(statements[0]).not.toMatch(/LIMIT/);
      expect(statements[2]).toMatch(/DELETE FROM stream_collaborator/);
    });

    it('native: only the reverse-mention lane, deleting, with no limit; PostgreSQL is never reached', async () => {
      const phantomCleanup = phantomStore();

      await job(dailyJobsFor(nativeRuntime({ phantomCleanup })), 'cleanup-phantom-collabs')
        .run({ signal: new AbortController().signal });

      expect(phantomCleanup.reverseCandidates).toHaveBeenCalledWith(null);
      expect(phantomCleanup.deletePhantoms).toHaveBeenCalledWith('reverse_mention', [ID]);
      expect(phantomCleanup.regexCandidates).not.toHaveBeenCalled();
      expect(mocks.execute).not.toHaveBeenCalled();
    });
  });

  // Members-only tags (contract-pr1 §2.3): 04:30 JST, after both PST and PDT
  // midnight and outside JP prime time. The lane is the poll runtime's single
  // instance, so the daily job, the 30-minute event runs and their revalidation
  // counter share one state and one promise chain.
  describe('youtube-availability-daily', () => {
    it('is scheduled at 19:30 UTC on native D1 only', () => {
      expect(dailyJobsFor().map(j => j.name)).not.toContain('youtube-availability-daily');
      expect(job(dailyJobsFor(nativeRuntime()), 'youtube-availability-daily').atUtc).toEqual({ hour: 19, minute: 30 });
    });

    // Review round 1, finding 8: the lane's daily bound is "at most 150 units per claim, at most 2 claims in one
    // Pacific day". The default 90-minute reclaim would retake a slot after every attempt that dies before it
    // records completion, so this slot is never retaken within its 24 hours; the next slot runs normally.
    it('is never reclaimed within its 24-hour slot', () => {
      expect(job(dailyJobsFor(nativeRuntime()), 'youtube-availability-daily').retryAfterMs).toBe(24 * 60 * 60_000);
    });

    it('runs runtime.poll.availability.runDaily, the lane runPoll receives, and a rejection propagates', async () => {
      const availability = {
        runDaily: vi.fn().mockResolvedValueOnce({ mode: 'daily' }).mockRejectedValueOnce(new Error('ended (database)')),
      };
      const runtime = nativeRuntime({ availability });
      const signal = new AbortController().signal;
      const spec = job(dailyJobsFor(runtime), 'youtube-availability-daily');
      await expect(spec.run({ signal })).resolves.toEqual({ mode: 'daily' });
      expect(availability.runDaily).toHaveBeenCalledWith({ signal });
      expect(availability.runDaily.mock.contexts[0]).toBe((runtime as unknown as { poll: { availability: unknown } }).poll.availability);
      await expect(spec.run({ signal })).rejects.toThrow(/database/);
      expect(mocks.execute).not.toHaveBeenCalled();
    });

    // §7 measures the lane by the d1Transport 'availability' label on /monitor, so the daily
    // job's D1 traffic must carry it like the poll loop's event runs do.
    it('runs under the availability D1 label', async () => {
      const { attachD1TransportMeter, createD1TransportMeter, currentD1Label } = await import('../lib/d1-transport-meter');
      attachD1TransportMeter(createD1TransportMeter());
      let label: string | undefined;
      const availability = { runDaily: vi.fn(async () => { label = currentD1Label(); return { mode: 'daily' }; }) };
      await job(dailyJobsFor(nativeRuntime({ availability })), 'youtube-availability-daily').run({ signal: new AbortController().signal });
      expect(label).toBe('availability');
    });
  });

  // Archive "Unavailable" tags (pr2-plan.md): 05:05 JST, after the members job's 15-minute slot, still after both PST
  // and PDT midnight and outside JP prime time. The lane is the poll runtime's single instance.
  describe('youtube-archive-availability-daily', () => {
    it('is scheduled at 20:05 UTC on native D1 only, and never reclaimed within its 24-hour slot', () => {
      expect(dailyJobsFor().map(j => j.name)).not.toContain('youtube-archive-availability-daily');
      const spec = job(dailyJobsFor(nativeRuntime()), 'youtube-archive-availability-daily');
      expect(spec.atUtc).toEqual({ hour: 20, minute: 5 });
      expect(spec.retryAfterMs).toBe(24 * 60 * 60_000);
    });

    it('runs runtime.poll.archiveAvailability.runDaily under the archive-availability D1 label, and a rejection propagates', async () => {
      const { attachD1TransportMeter, createD1TransportMeter, currentD1Label } = await import('../lib/d1-transport-meter');
      attachD1TransportMeter(createD1TransportMeter());
      let label: string | undefined;
      const archiveAvailability = {
        runDaily: vi.fn(async () => { label = currentD1Label(); return { mode: 'daily' }; }),
      };
      const runtime = nativeRuntime({ archiveAvailability });
      const signal = new AbortController().signal;
      const spec = job(dailyJobsFor(runtime), 'youtube-archive-availability-daily');
      await expect(spec.run({ signal })).resolves.toEqual({ mode: 'daily' });
      expect(archiveAvailability.runDaily).toHaveBeenCalledWith({ signal });
      expect(archiveAvailability.runDaily.mock.contexts[0]).toBe((runtime as unknown as { poll: { archiveAvailability: unknown } }).poll.archiveAvailability);
      expect(label).toBe('archive-availability');
      archiveAvailability.runDaily.mockRejectedValueOnce(new Error('ended (provider)'));
      await expect(spec.run({ signal })).rejects.toThrow(/provider/);
    });
  });
});
