/**
 * The archive-availability lane (pr2-plan.md). Everything runs on a fake store over an in-memory row list, a fake
 * adapter, a fake oEmbed confirmer and a fake clock: no YouTube, D1 or timer is real.
 *
 * Failure modes these pin down, before the code exists (pr2-plan.md F4–F13, F16):
 * - an empty or mostly missing videos.list answer must not flag anything (chunk breaker);
 * - an omitted id is flagged only when oEmbed independently answers 403 or 404; 200, 401 and any other answer leave
 *   it unflagged; a members-only video (returned public) is never flagged;
 * - a flagged archive that YouTube lists as public or unlisted again is cleared;
 * - new flags are capped per run, oEmbed calls are capped per run;
 * - quota: the gate (mode, the 0.75 background ratio, NaN closed) and the quota_exceeded latch until the next Pacific
 *   day spend no provider call;
 * - every error ends the run, resolved with `ended`, never thrown into the tick; the daily job throws for its slot;
 * - restart loops: no run before boot + 60 min, so however often the daemon restarts there is at most one event run
 *   an hour (review r1 #3); single flight; the deadline releases a hung run;
 * - capacity (review r1 #2, #4; r2 #1, #2): every daily run reads the complete flagged set and the complete day's slice in
 *   keyset pages, so a restored archive anywhere in a flagged set of any size clears in the first daily run, and a
 *   slice of any size (more than 2,500 rows under one two-hex prefix included) is checked in full on its day;
 * - quota days (review r2 #3): event requests are counted by the Pacific day they are admitted on, including the two
 *   of a run that starts just before midnight, across a 25-hour day;
 * - the YOUTUBE_ARCHIVE_AVAILABILITY switch stops (off) or neuters (dry-run) every run without a release.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlatformError, youtubeQuotaDay } from '@tsukimi/platform';
import {
  ARCHIVE_BOOT_DELAY_MS,
  ARCHIVE_BOOT_JITTER_MS,
  ARCHIVE_EVENT_INTERVAL_MS,
  ARCHIVE_EVENT_DEADLINE_MS,
  ARCHIVE_EVENT_MAX_NEW_FLAGS,
  ARCHIVE_EVENT_MAX_OEMBED,
  ARCHIVE_DAILY_MAX_NEW_FLAGS,
  ARCHIVE_DAILY_PAGE,
  ARCHIVE_DAILY_RECENT_LIMIT,
  ARCHIVE_EVENT_LIMIT,
  createArchiveAvailabilityLane,
  type ArchiveAvailabilityStore,
} from './youtube-archive-availability';
import { pacificDayNumber } from './youtube-availability';
import type { OEmbedAnswer } from './youtube-oembed';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const T0 = Date.parse('2026-11-06T12:00:00.000Z');
const stamp = (ms: number) => new Date(ms).toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');
const vid = (n: number) => `v${String(n).padStart(10, '0')}`;
const rid = (n: number, slice = '0') => `${slice}${String(n).padStart(7, '0')}-0000-4000-8000-000000000000`;
const HEX = '0123456789abcdef';
/** A row id with both of its first two hex digits chosen (real UUIDs spread over both). */
const rid2 = (n: number, first: string, second: string) => `${first}${second}${String(n).padStart(6, '0')}-0000-4000-8000-000000000000`;
const byId = (a: FakeRow, b: FakeRow) => (a.rowId < b.rowId ? -1 : a.rowId > b.rowId ? 1 : 0);
/** The D1 keyset pages: ids strictly after the cursor ('' = from the start), in id order. */
const after = (list: FakeRow[], cursor: string) => list.filter(r => r.rowId > cursor).sort(byId);

interface FakeRow { rowId: string; videoId: string; endedAt: number; unavailableAt: string | null }
type Status = { privacyStatus?: string | null; uploadStatus?: string | null };

function harness(options: {
  rows?: FakeRow[];
  /** A clock shared with other harnesses (restart loops). */
  clock?: { t: number };
  statuses?: Record<string, Status>;
  oembed?: Record<string, OEmbedAnswer['verdict']>;
  snapshot?: Partial<{ mode: string; backgroundUnitsUsed: number; backgroundLimit: number }>;
  /** Runs inside each selectEndedSince call (a slow read). */
  onSelect?: () => void;
} = {}) {
  const clock = options.clock ?? { t: T0 };
  const rows: FakeRow[] = options.rows ?? [];
  const statuses: Record<string, Status> = options.statuses ?? {};
  const oembedAnswers = options.oembed ?? {};
  const calls = { status: [] as string[][], statusAt: [] as number[], oembed: [] as string[], mark: [] as string[][], clear: [] as string[][], selects: [] as string[] };
  const errors: { status?: () => unknown; mark?: () => unknown; select?: () => unknown } = {};
  const sel = (list: FakeRow[], limit: number) => ({
    rows: list.slice(0, limit).map(r => ({ rowId: r.rowId, videoId: r.videoId, unavailable: r.unavailableAt !== null })),
    truncated: list.length > limit,
  });
  const store: ArchiveAvailabilityStore = {
    async selectEndedSince(fromStamp, limit) {
      calls.selects.push(`since:${fromStamp}:${limit}`);
      options.onSelect?.();
      if (errors.select) throw errors.select();
      return sel(rows.filter(r => stamp(r.endedAt) >= fromStamp).sort((a, b) => b.endedAt - a.endedAt), limit);
    },
    async selectSlice(slice, cursor, limit) {
      calls.selects.push(`slice:${slice}:${cursor}:${limit}`);
      if (errors.select) throw errors.select();
      return sel(after(rows.filter(r => r.rowId.startsWith(HEX[slice]!)), cursor), limit);
    },
    async selectFlagged(cursor, limit) {
      calls.selects.push(`flagged:${cursor}:${limit}`);
      if (errors.select) throw errors.select();
      return sel(after(rows.filter(r => r.unavailableAt !== null), cursor), limit);
    },
    async mark(rowIds, at) {
      calls.mark.push([...rowIds]);
      if (errors.mark) throw errors.mark();
      const out = rows.filter(r => rowIds.includes(r.rowId) && r.unavailableAt === null);
      for (const r of out) r.unavailableAt = at;
      return out.map(r => ({ rowId: r.rowId, videoId: r.videoId }));
    },
    async clear(rowIds) {
      calls.clear.push([...rowIds]);
      const out = rows.filter(r => rowIds.includes(r.rowId) && r.unavailableAt !== null);
      for (const r of out) r.unavailableAt = null;
      return out.map(r => ({ rowId: r.rowId, videoId: r.videoId }));
    },
  };
  const youtube = {
    fetchVideoStatuses: vi.fn(async (ids: readonly string[], opts: { onDispatch?: () => void } = {}) => {
      calls.status.push([...ids]);
      calls.statusAt.push(clock.t);
      if (errors.status) throw errors.status();
      opts.onDispatch?.();
      return { items: ids.filter(id => statuses[id] !== undefined).map(id => ({
        id, privacyStatus: statuses[id]!.privacyStatus ?? null, uploadStatus: statuses[id]!.uploadStatus ?? null })) };
    }),
  };
  const oembed = {
    check: vi.fn(async (id: string, signal: AbortSignal): Promise<OEmbedAnswer> => {
      if (signal.aborted) throw signal.reason;
      calls.oembed.push(id);
      const verdict = oembedAnswers[id] ?? 'unjudged';
      return { verdict, status: { available: 200, private: 403, removed: 404, unjudged: 401 }[verdict] };
    }),
  };
  const quotaSnapshot = vi.fn(async () => ({ mode: 'normal', backgroundUnitsUsed: 100, backgroundLimit: 50_000, ...options.snapshot }));
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const lane = createArchiveAvailabilityLane({
    store, youtube: youtube as never, oembed, quotaSnapshot: quotaSnapshot as never, now: () => clock.t, random: () => 0, log,
  });
  return { lane, rows, statuses, calls, errors, youtube, oembed, quotaSnapshot, log,
    advance: (ms: number) => { clock.t += ms; }, at: () => clock.t };
}

const signal = () => new AbortController().signal;
const row = (n: number, endedAgo: number, extra: Partial<FakeRow> = {}): FakeRow =>
  ({ rowId: rid(n), videoId: vid(n), endedAt: T0 - endedAgo, unavailableAt: null, ...extra });
const armed = (h: ReturnType<typeof harness>) => { h.lane.armEventRuns(T0 - ARCHIVE_BOOT_DELAY_MS - ARCHIVE_BOOT_JITTER_MS); return h; };

afterEach(() => { vi.unstubAllEnvs(); });

describe('archive availability lane: classification (event run)', () => {
  it('marks a returned private video and a failed, rejected or deleted upload; clears a flagged public or unlisted one', async () => {
    const h = armed(harness({
      rows: [row(1, HOUR), row(2, 2 * HOUR), row(3, 3 * HOUR), row(4, 4 * HOUR), row(5, 5 * HOUR, { unavailableAt: stamp(T0 - DAY) }),
        row(6, 6 * HOUR, { unavailableAt: stamp(T0 - DAY) }), row(7, 7 * HOUR), row(8, 8 * HOUR)],
      statuses: { [vid(1)]: { privacyStatus: 'private' }, [vid(2)]: { privacyStatus: 'public', uploadStatus: 'failed' },
        [vid(3)]: { privacyStatus: 'public', uploadStatus: 'rejected' }, [vid(4)]: { privacyStatus: 'public', uploadStatus: 'deleted' },
        [vid(5)]: { privacyStatus: 'public', uploadStatus: 'processed' }, [vid(6)]: { privacyStatus: 'unlisted' },
        [vid(7)]: { privacyStatus: 'public', uploadStatus: 'processed' }, [vid(8)]: { privacyStatus: 'public', uploadStatus: 'uploaded' } },
    }));
    const result = await h.lane.runEventIfDue(signal());
    expect(result).toMatchObject({ mode: 'event', skipped: null, ended: null, candidates: 8, units: 1, marked: 4, cleared: 2, missing: 0 });
    expect(h.rows.filter(r => r.unavailableAt !== null).map(r => r.rowId).sort()).toEqual([rid(1), rid(2), rid(3), rid(4)]);
    expect(h.rows.find(r => r.rowId === rid(1))!.unavailableAt).toBe(stamp(T0));
    expect(h.calls.oembed).toEqual([]);
    expect(h.calls.selects).toEqual([`since:${stamp(T0 - 48 * HOUR)}:100`]);
    expect(h.lane.takeChanged()).toBe(6);
    expect(h.lane.takeChanged()).toBe(0);
  });

  it('flags an omitted id only when oEmbed answers 403 or 404; 200 and unjudged answers leave it; a flagged omission is unchanged', async () => {
    const h = armed(harness({
      rows: [row(1, HOUR), row(2, HOUR), row(3, HOUR), row(4, HOUR), row(5, HOUR, { unavailableAt: stamp(T0 - DAY) }),
        ...Array.from({ length: 10 }, (_, i) => row(20 + i, 2 * HOUR))],
      statuses: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [vid(20 + i), { privacyStatus: 'public' }])),
      oembed: { [vid(1)]: 'private', [vid(2)]: 'removed', [vid(3)]: 'available', [vid(4)]: 'unjudged' },
    }));
    const result = await h.lane.runEventIfDue(signal());
    expect(result).toMatchObject({ ended: null, missing: 5, oembed: 4, marked: 2, cleared: 0, unjudgedChunks: 0 });
    expect(result!.oembedVerdicts).toEqual({ available: 1, private: 1, removed: 1, unjudged: 1 });
    expect(h.calls.oembed.sort()).toEqual([vid(1), vid(2), vid(3), vid(4)]);
    expect(h.rows.filter(r => r.unavailableAt !== null).map(r => r.rowId).sort()).toEqual([rid(1), rid(2), rid(5)]);
    expect(h.log.warn).toHaveBeenCalledWith('archive availability: omitted but oEmbed answers 200', expect.objectContaining({ videoId: vid(3) }));
  });

  it('never flags a members-only video, which videos.list returns as public', async () => {
    const h = armed(harness({ rows: [row(1, HOUR)], statuses: { [vid(1)]: { privacyStatus: 'public', uploadStatus: 'processed' } } }));
    expect(await h.lane.runEventIfDue(signal())).toMatchObject({ marked: 0, cleared: 0, missing: 0 });
    expect(h.calls.oembed).toEqual([]);
  });

  it.each([
    ['a chunk of 10 or more with no items', 12, 0],
    ['a chunk with more than half its ids missing', 10, 4],
  ])('leaves the missing ids of %s unjudged: no oEmbed and no flag', async (_name, size, returned) => {
    const h = armed(harness({
      rows: Array.from({ length: size }, (_, i) => row(i + 1, HOUR)),
      statuses: Object.fromEntries(Array.from({ length: returned }, (_, i) => [vid(i + 1), { privacyStatus: 'public' }])),
      oembed: Object.fromEntries(Array.from({ length: size }, (_, i) => [vid(i + 1), 'private'])),
    }));
    const result = await h.lane.runEventIfDue(signal());
    expect(result).toMatchObject({ ended: null, marked: 0, oembed: 0, unjudgedChunks: 1 });
    expect(h.calls.oembed).toEqual([]);
    expect(h.log.warn).toHaveBeenCalledWith('archive availability: chunk breaker', expect.objectContaining({ ids: size, returned }));
  });

  it('judges a small chunk with every id missing (fewer than 10 ids)', async () => {
    const h = armed(harness({ rows: [row(1, HOUR), row(2, HOUR)], oembed: { [vid(1)]: 'private', [vid(2)]: 'removed' } }));
    expect(await h.lane.runEventIfDue(signal())).toMatchObject({ marked: 2, unjudgedChunks: 0 });
  });

  it('caps oEmbed calls and new flags per event run, and logs the caps', async () => {
    // 100 rows, 30 of them omitted and spread so no chunk of 50 is more than half missing.
    const n = 30;
    const omitted = (i: number) => i % 10 < 3;
    const h = armed(harness({
      rows: Array.from({ length: 100 }, (_, i) => row(i + 1, HOUR + i * MIN)),
      statuses: Object.fromEntries(Array.from({ length: 100 }, (_, i) => i).filter(i => !omitted(i)).map(i => [vid(i + 1), { privacyStatus: 'public' }])),
      oembed: Object.fromEntries(Array.from({ length: 100 }, (_, i) => i).filter(omitted).map(i => [vid(i + 1), 'private'])),
    }));
    const result = await h.lane.runEventIfDue(signal());
    expect(result!.oembed).toBe(ARCHIVE_EVENT_MAX_OEMBED);
    expect(result!.marked).toBe(ARCHIVE_EVENT_MAX_OEMBED);
    expect(result!.oembedCapped).toBe(n - ARCHIVE_EVENT_MAX_OEMBED);
    expect(h.log.info).toHaveBeenCalledWith('archive availability: oEmbed cap reached', expect.objectContaining({ cap: ARCHIVE_EVENT_MAX_OEMBED }));
  });

  it('caps new flags per run, whatever their source', async () => {
    const n = ARCHIVE_EVENT_MAX_NEW_FLAGS + 15;
    const h = armed(harness({
      rows: Array.from({ length: n }, (_, i) => row(i + 1, HOUR)),
      statuses: Object.fromEntries(Array.from({ length: n }, (_, i) => [vid(i + 1), { privacyStatus: 'private' }])),
    }));
    const result = await h.lane.runEventIfDue(signal());
    expect(result).toMatchObject({ marked: ARCHIVE_EVENT_MAX_NEW_FLAGS, flagsCapped: 15 });
    expect(h.rows.filter(r => r.unavailableAt !== null)).toHaveLength(ARCHIVE_EVENT_MAX_NEW_FLAGS);
    expect(h.log.warn).toHaveBeenCalledWith('archive availability: new-flag cap reached', expect.objectContaining({ cap: ARCHIVE_EVENT_MAX_NEW_FLAGS }));
  });

  it('logs every mark and clear per row', async () => {
    const h = armed(harness({
      rows: [row(1, HOUR), row(2, HOUR, { unavailableAt: stamp(T0 - DAY) }), row(3, HOUR)],
      statuses: { [vid(1)]: { privacyStatus: 'private' }, [vid(2)]: { privacyStatus: 'public' } },
      oembed: { [vid(3)]: 'removed' },
    }));
    await h.lane.runEventIfDue(signal());
    expect(h.log.info).toHaveBeenCalledWith('archive availability: marked', { mode: 'event', rowId: rid(1), videoId: vid(1), reason: 'private' });
    expect(h.log.info).toHaveBeenCalledWith('archive availability: marked', { mode: 'event', rowId: rid(3), videoId: vid(3), reason: 'oembed_404' });
    expect(h.log.info).toHaveBeenCalledWith('archive availability: cleared', { mode: 'event', rowId: rid(2), videoId: vid(2), privacyStatus: 'public' });
  });
});

describe('archive availability lane: daily run', () => {
  it('checks the flagged rows, the last 30 days and the day\'s 1/16 slice, deduplicated, and marks and clears', async () => {
    const slice = pacificDayNumber(T0) % 16;
    const digit = HEX[slice]!;
    const other = digit === '0' ? '1' : '0';
    const h = harness({
      rows: [
        row(1, 2 * DAY, { unavailableAt: stamp(T0 - 9 * DAY) }), // flagged, public again → clear
        row(2, 10 * DAY), // recent, private → mark
        { rowId: rid(3, digit), videoId: vid(3), endedAt: T0 - 300 * DAY, unavailableAt: null }, // slice, omitted, oEmbed 404 → mark
        { rowId: rid(4, other), videoId: vid(4), endedAt: T0 - 300 * DAY, unavailableAt: null }, // other slice: not checked
        { rowId: rid(5, digit), videoId: vid(5), endedAt: T0 - 20 * DAY, unavailableAt: null }, // recent and in slice: once
      ],
      statuses: { [vid(1)]: { privacyStatus: 'public' }, [vid(2)]: { privacyStatus: 'private' }, [vid(5)]: { privacyStatus: 'public' } },
      oembed: { [vid(3)]: 'removed' },
    });
    const result = await h.lane.runDaily({ signal: signal() });
    expect(h.calls.selects).toEqual([`flagged::${ARCHIVE_DAILY_PAGE}`, `since:${stamp(T0 - 30 * DAY)}:${ARCHIVE_DAILY_RECENT_LIMIT}`,
      `slice:${slice}::${ARCHIVE_DAILY_PAGE}`]);
    expect(h.calls.status.flat().sort()).toEqual([vid(1), vid(2), vid(3), vid(5)]);
    expect(result).toMatchObject({ mode: 'daily', ended: null, candidates: 4, flagged: 1, units: 1, marked: 2, cleared: 1, slice });
    expect(h.rows.filter(r => r.unavailableAt !== null).map(r => r.videoId).sort()).toEqual([vid(2), vid(3)]);
  });

  it('reads the complete flagged set and the complete slice in keyset pages, deduplicated, at most 50 ids a call', async () => {
    expect(ARCHIVE_DAILY_PAGE).toBe(1000);
    const digit = HEX[pacificDayNumber(T0) % 16]!;
    const elsewhere = (i: number) => { const d = HEX[i % 16]!; return d === digit ? HEX[(i + 1) % 16]! : d; };
    // 2,400 flagged rows (three pages), 1,200 recent rows (over the recent limit) and a 2,600-row slice (three pages),
    // none of them overlapping.
    const rows: FakeRow[] = [
      ...Array.from({ length: 2400 }, (_, i) => ({ rowId: rid2(i, elsewhere(i), 'f'), videoId: vid(i), endedAt: T0 - 300 * DAY, unavailableAt: stamp(T0 - 9 * DAY) })),
      ...Array.from({ length: 1200 }, (_, i) => row(10_000 + i, DAY + i * MIN, { rowId: rid2(10_000 + i, elsewhere(i), '1') })),
      ...Array.from({ length: 2600 }, (_, i) => ({ rowId: rid2(20_000 + i, digit, HEX[i % 16]!), videoId: vid(20_000 + i), endedAt: T0 - 300 * DAY, unavailableAt: null })),
    ];
    const h = harness({ rows, statuses: Object.fromEntries(rows.map(r => [r.videoId, { privacyStatus: r.unavailableAt ? 'private' : 'public' }])) });
    const result = await h.lane.runDaily({ signal: signal() });
    const flaggedIds = rows.filter(r => r.unavailableAt !== null).map(r => r.rowId).sort();
    const sliceIds = rows.filter(r => r.rowId.startsWith(digit)).map(r => r.rowId).sort();
    expect(h.calls.selects).toEqual([
      `flagged::1000`, `flagged:${flaggedIds[999]}:1000`, `flagged:${flaggedIds[1999]}:1000`,
      `since:${stamp(T0 - 30 * DAY)}:${ARCHIVE_DAILY_RECENT_LIMIT}`,
      `slice:${pacificDayNumber(T0) % 16}::1000`, `slice:${pacificDayNumber(T0) % 16}:${sliceIds[999]}:1000`, `slice:${pacificDayNumber(T0) % 16}:${sliceIds[1999]}:1000`,
    ]);
    const total = 2400 + ARCHIVE_DAILY_RECENT_LIMIT + 2600;
    expect(result).toMatchObject({ ended: null, truncated: true, candidates: total, flagged: 2400 });
    expect(new Set(h.calls.status.flat()).size).toBe(total);
    expect(h.calls.status.every(ids => ids.length <= 50)).toBe(true);
    expect(result.units).toBe(h.calls.status.length);
    expect(result.units).toBe(total / 50);
    // Only the recent selection has a limit now; the flagged set and the slice are read in full.
    expect(h.log.info).toHaveBeenCalledWith('archive availability: selection capacity reached', expect.objectContaining({ mode: 'daily', selection: 'recent' }));
    expect(h.log.warn).not.toHaveBeenCalledWith('archive availability: selection capacity reached', expect.anything());
  });

  it('checks every flagged row in every daily run: a restored archive past the first 1,000 flags clears in the first run', async () => {
    // 1,200 enduring private flags over every first digit and one restored archive near the end of the id order, all
    // old and outside today's slice (review r2 #1).
    const digit = HEX[pacificDayNumber(T0) % 16]!;
    const last = digit === 'f' ? 'e' : 'f';
    const flags = Array.from({ length: 1200 }, (_, i) =>
      ({ rowId: rid2(i, HEX[i % 16]!, '1'), videoId: vid(i), endedAt: T0 - 300 * DAY, unavailableAt: stamp(T0 - 20 * DAY) }));
    const restored: FakeRow = { rowId: rid2(9_999, last, 'f'), videoId: vid(9_999), endedAt: T0 - 300 * DAY, unavailableAt: stamp(T0 - DAY) };
    const h = harness({ rows: [...flags, restored],
      statuses: { ...Object.fromEntries(flags.map(r => [r.videoId, { privacyStatus: 'private' }])), [vid(9_999)]: { privacyStatus: 'public' } } });
    expect([...flags, restored].map(r => r.rowId).sort().indexOf(restored.rowId)).toBeGreaterThanOrEqual(1000);
    const result = await h.lane.runDaily({ signal: signal() });
    expect(result).toMatchObject({ ended: null, cleared: 1, marked: 0, flagged: 1201 });
    expect(h.rows.find(r => r.videoId === vid(9_999))!.unavailableAt).toBeNull();
    expect(h.log.info).toHaveBeenCalledWith('archive availability: cleared', expect.objectContaining({ mode: 'daily', videoId: vid(9_999) }));
  });

  it('checks a slice in full on its day, even with more than 2,500 old rows under one two-hex prefix', async () => {
    const day0 = pacificDayNumber(T0);
    const digit = HEX[day0 % 16]!;
    const n = 2600;
    const rows: FakeRow[] = Array.from({ length: n }, (_, i) =>
      ({ rowId: rid2(i, digit, '5'), videoId: vid(i), endedAt: T0 - 300 * DAY, unavailableAt: null }));
    const h = harness({ rows, statuses: Object.fromEntries(rows.map(r => [r.videoId, { privacyStatus: 'public' }])) });
    for (let d = 0; d < 32; d += 1) {
      const before = h.calls.status.length;
      const result = await h.lane.runDaily({ signal: signal() });
      const seen = new Set(h.calls.status.slice(before).flat());
      // On the slice's day (twice in 32 days) every row is requested; on other days none of them.
      expect(seen.size).toBe(result.slice === day0 % 16 ? n : 0);
      h.advance(DAY);
    }
  });

  it('caps new flags per daily run', async () => {
    const n = ARCHIVE_DAILY_MAX_NEW_FLAGS + 20;
    const h = harness({ rows: Array.from({ length: n }, (_, i) => row(i + 1, DAY)),
      statuses: Object.fromEntries(Array.from({ length: n }, (_, i) => [vid(i + 1), { privacyStatus: 'private' }])) });
    expect(await h.lane.runDaily({ signal: signal() })).toMatchObject({ marked: ARCHIVE_DAILY_MAX_NEW_FLAGS, flagsCapped: 20 });
  });

  it('throws for its slot when the run ends on an error, and not on a quota latch', async () => {
    const h = harness({ rows: [row(1, DAY)] });
    h.errors.status = () => new PlatformError('boom', undefined, 'rate_limited');
    await expect(h.lane.runDaily({ signal: signal() })).rejects.toThrow(/youtube-archive-availability-daily ended \(provider\)/);
    const q = harness({ rows: [row(1, DAY)] });
    q.errors.status = () => new PlatformError('quota', undefined, 'quota_exceeded');
    await expect(q.lane.runDaily({ signal: signal() })).resolves.toMatchObject({ ended: { reason: 'quota_exceeded' } });
  });
});

describe('archive availability lane: gate, switch and errors', () => {
  it.each([
    [{ mode: 'throttled' }],
    [{ backgroundUnitsUsed: 37_500, backgroundLimit: 50_000 }],
    [{ backgroundUnitsUsed: Number.NaN }],
    [{ backgroundLimit: 0 }],
  ])('skips before any read or call when the gate is closed: %j', async (snapshot) => {
    const h = armed(harness({ rows: [row(1, HOUR)], snapshot }));
    expect(await h.lane.runEventIfDue(signal())).toMatchObject({ skipped: 'gate', units: 0 });
    expect(h.calls.selects).toEqual([]);
    expect(h.youtube.fetchVideoStatuses).not.toHaveBeenCalled();
  });

  it('latches on quota_exceeded until the next Pacific day', async () => {
    const h = armed(harness({ rows: [row(1, HOUR)] }));
    h.errors.status = () => new PlatformError('quota', undefined, 'quota_exceeded');
    expect(await h.lane.runEventIfDue(signal())).toMatchObject({ ended: { reason: 'quota_exceeded' } });
    h.errors.status = undefined;
    h.advance(ARCHIVE_EVENT_INTERVAL_MS);
    expect(await h.lane.runEventIfDue(signal())).toMatchObject({ skipped: 'latched', units: 0 });
    expect(h.calls.status).toHaveLength(1);
    h.advance(DAY);
    expect(await h.lane.runEventIfDue(signal())).toMatchObject({ skipped: null, ended: null });
  });

  it.each([
    ['admission', () => new Error('admission deadline'), false],
    ['transport', () => new TypeError('fetch failed'), true],
    ['unauthorized', () => new PlatformError('key', undefined, 'unauthorized'), true],
    ['transport', () => new PlatformError('unhealthy', undefined, 'transport_unhealthy'), true],
    ['provider', () => new PlatformError('slow down', undefined, 'rate_limited'), true],
    ['provider', () => new PlatformError('5xx'), true],
    ['invalid_response', () => new PlatformError('YouTube returned an invalid video status page'), true],
  ])('ends the run as %s, resolved and logged, writing nothing', async (reason, error, dispatched) => {
    const h = armed(harness({ rows: [row(1, HOUR), row(2, HOUR)], statuses: { [vid(1)]: { privacyStatus: 'private' } } }));
    h.youtube.fetchVideoStatuses.mockImplementationOnce(async (_ids, opts = {}) => {
      if (dispatched) (opts as { onDispatch?: () => void }).onDispatch?.();
      throw error();
    });
    const result = await h.lane.runEventIfDue(signal());
    expect(result).toMatchObject({ ended: { reason }, marked: 0 });
    expect(h.calls.mark).toEqual([]);
    expect(h.log.error).toHaveBeenCalledWith('archive availability: run ended', expect.anything(), expect.objectContaining({ reason }));
  });

  it('ends the run on a D1 error', async () => {
    const h = armed(harness({ rows: [row(1, HOUR)], statuses: { [vid(1)]: { privacyStatus: 'private' } } }));
    h.errors.mark = () => new Error('Unknown archive-availability mark acknowledgement; do not retry');
    expect(await h.lane.runEventIfDue(signal())).toMatchObject({ ended: { reason: 'database' }, marked: 0 });
    const s = armed(harness({ rows: [row(1, HOUR)] }));
    s.errors.select = () => new Error('D1 down');
    expect(await s.lane.runEventIfDue(signal())).toMatchObject({ ended: { reason: 'database' } });
    expect(s.youtube.fetchVideoStatuses).not.toHaveBeenCalled();
  });

  it('an oEmbed rejection without a caller abort ends the run as provider, not aborted, and marks nothing', async () => {
    const h = armed(harness({ rows: [row(1, HOUR)] }));
    h.oembed.check.mockRejectedValueOnce(new Error('unexpected confirmer failure'));
    expect(await h.lane.runEventIfDue(signal())).toMatchObject({ ended: { reason: 'provider' }, marked: 0 });
  });

  it('YOUTUBE_ARCHIVE_AVAILABILITY=off skips before any read; an unknown value is off and warned; dry-run writes nothing', async () => {
    vi.stubEnv('YOUTUBE_ARCHIVE_AVAILABILITY', 'off');
    const off = armed(harness({ rows: [row(1, HOUR)] }));
    expect(await off.lane.runEventIfDue(signal())).toMatchObject({ skipped: 'disabled' });
    expect(off.quotaSnapshot).not.toHaveBeenCalled();
    vi.stubEnv('YOUTUBE_ARCHIVE_AVAILABILITY', 'maybe');
    const odd = armed(harness({ rows: [row(1, HOUR)] }));
    expect(await odd.lane.runEventIfDue(signal())).toMatchObject({ skipped: 'disabled' });
    expect(odd.log.warn).toHaveBeenCalledWith('archive availability: unknown YOUTUBE_ARCHIVE_AVAILABILITY value; the lane stays off', expect.anything());
    vi.stubEnv('YOUTUBE_ARCHIVE_AVAILABILITY', 'dry-run');
    const dry = armed(harness({ rows: [row(1, HOUR), row(2, HOUR, { unavailableAt: stamp(T0 - DAY) }), row(3, HOUR)],
      statuses: { [vid(1)]: { privacyStatus: 'private' }, [vid(2)]: { privacyStatus: 'public' } }, oembed: { [vid(3)]: 'private' } }));
    expect(await dry.lane.runEventIfDue(signal())).toMatchObject({ dryRun: true, marked: 2, cleared: 1 });
    expect(dry.calls.mark).toEqual([]);
    expect(dry.calls.clear).toEqual([]);
    expect(dry.rows.filter(r => r.unavailableAt !== null).map(r => r.rowId)).toEqual([rid(2)]);
    expect(dry.lane.takeChanged()).toBe(0);
  });
});

describe('archive availability lane: cadence', () => {
  it('runs no event run before boot + 60 min, then at most one an hour', async () => {
    expect(ARCHIVE_BOOT_DELAY_MS).toBe(ARCHIVE_EVENT_INTERVAL_MS);
    const h = harness({ rows: [row(1, HOUR)], statuses: { [vid(1)]: { privacyStatus: 'public' } } });
    expect(h.lane.isEventRunDue()).toBe(false);
    expect(await h.lane.runEventIfDue(signal())).toBeNull();
    h.lane.armEventRuns();
    h.advance(ARCHIVE_BOOT_DELAY_MS - 1);
    expect(h.lane.isEventRunDue()).toBe(false);
    h.advance(1);
    expect(h.lane.isEventRunDue()).toBe(true);
    expect(await h.lane.runEventIfDue(signal())).toMatchObject({ mode: 'event' });
    h.advance(ARCHIVE_EVENT_INTERVAL_MS - 1);
    expect(h.lane.isEventRunDue()).toBe(false);
    expect(await h.lane.runEventIfDue(signal())).toBeNull();
    h.advance(1);
    expect(h.lane.isEventRunDue()).toBe(true);
  });

  it.each([31, 36, 45, 59, 61, 90, 125])('a daemon restarting every %i minutes runs at most 24 event runs a day', async (period) => {
    const clock = { t: T0 };
    const rows = Array.from({ length: 60 }, (_, i) => row(i + 1, HOUR));
    const end = T0 + DAY;
    let runs = 0;
    while (clock.t < end) {
      const h = harness({ rows, clock, statuses: Object.fromEntries(rows.map(r => [r.videoId, { privacyStatus: 'public' }])) });
      h.lane.armEventRuns();
      const restartAt = Math.min(clock.t + period * MIN, end);
      while (clock.t < restartAt) {
        if (await h.lane.runEventIfDue(signal())) runs += 1;
        clock.t += MIN;
      }
    }
    expect(runs).toBeLessThanOrEqual(24);
    if (period > 61) expect(runs).toBeGreaterThan(0);
  });

  it('counts event requests by Pacific quota day: at most 52 on a 25-hour day, two of them carried in across midnight', async () => {
    // 2026-11-01 is the 25-hour Pacific day (PDT ends): 07:00Z to 08:00Z the next day. The first run starts at
    // 23:59:50 PDT the day before, and its slow selection (11 s) pushes both of its requests past midnight (review r2 #3).
    const dayStart = Date.parse('2026-11-01T07:00:00.000Z'), dayEnd = Date.parse('2026-11-02T08:00:00.000Z');
    const clock = { t: dayStart - 10_000 };
    const quotaDay = youtubeQuotaDay(new Date(dayStart + HOUR));
    expect(youtubeQuotaDay(new Date(dayStart - 1))).not.toBe(quotaDay);
    expect(youtubeQuotaDay(new Date(dayEnd - 1))).toBe(quotaDay);
    expect(youtubeQuotaDay(new Date(dayEnd))).not.toBe(quotaDay);
    const rows = Array.from({ length: ARCHIVE_EVENT_LIMIT }, (_, i) =>
      ({ rowId: rid(i + 1), videoId: vid(i + 1), endedAt: dayStart - HOUR, unavailableAt: null }));
    let slow = true;
    const h = harness({ rows, clock, statuses: Object.fromEntries(rows.map(r => [r.videoId, { privacyStatus: 'public' }])),
      onSelect: () => { if (slow) { slow = false; clock.t += 11_000; } } });
    h.lane.armEventRuns(clock.t - ARCHIVE_BOOT_DELAY_MS);
    while (clock.t < dayEnd + HOUR) {
      await h.lane.runEventIfDue(signal());
      clock.t += 10_000;
    }
    expect(h.calls.status.every(ids => ids.length === 50)).toBe(true);
    const inDay = h.calls.statusAt.filter(at => youtubeQuotaDay(new Date(at)) === quotaDay).length;
    // 25 runs start inside the day (2 requests each) and the run started at 23:59:50 adds its 2.
    expect(inDay).toBe(52);
  });

  it('is single flight: no event run is due while a run is in flight, and the deadline releases a hung run', async () => {
    vi.useFakeTimers();
    try {
      const h = armed(harness({ rows: [row(1, HOUR)] }));
      h.youtube.fetchVideoStatuses.mockImplementationOnce(() => new Promise(() => undefined));
      const pending = h.lane.runEventIfDue(signal());
      h.advance(ARCHIVE_EVENT_INTERVAL_MS);
      expect(h.lane.isEventRunDue()).toBe(false);
      await vi.advanceTimersByTimeAsync(ARCHIVE_EVENT_DEADLINE_MS + 1);
      await expect(pending).resolves.toMatchObject({ ended: { reason: 'aborted' } });
      expect(h.lane.isEventRunDue()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a caller abort ends the run as aborted', async () => {
    const h = armed(harness({ rows: [row(1, HOUR)] }));
    const controller = new AbortController();
    controller.abort(new Error('stop'));
    expect(await h.lane.runEventIfDue(controller.signal)).toMatchObject({ ended: { reason: 'aborted' } });
  });

  it('logs one swept line per run with its counts', async () => {
    const h = armed(harness({ rows: [row(1, HOUR)], statuses: { [vid(1)]: { privacyStatus: 'public' } } }));
    await h.lane.runEventIfDue(signal());
    expect(h.log.info).toHaveBeenCalledWith('archive availability: swept', expect.objectContaining({
      mode: 'event', candidates: 1, units: 1, privacy: { public: 1, unlisted: 0, private: 0, other: 0 } }));
  });
});
