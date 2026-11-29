/**
 * The members-only availability lane (contract-pr1 §2.3; design 2026-11-05 §2,
 * §4, §11). Everything runs on a fake store over an in-memory row list, a fake
 * adapter and a fake clock: no YouTube, D1 or timer is real.
 *
 * Failure modes these pin down, before the code exists:
 * - restart loops: no run before boot + 30 min, at most one run per 30 min, single flight;
 * - quota: the gate (mode and the 0.75 background ratio, NaN/Infinity closed) and the
 *   quota_exceeded latch until the next Pacific day spend 0 provider calls;
 * - uploads-like or anomalous UUMO data: the ratio breaker writes nothing;
 * - 404/403/empty playlists: 24 h no-members cache, no writes;
 * - wrong clears: only a complete daily walk clears, at most 3 per channel, never a row
 *   younger than 24 h or present on any page; backfill never clears;
 * - hung runs: the 120 s deadline releases single flight;
 * - errors never escape: every run resolves, with `ended` set.
 *
 * Added after review round 1 (P1 never ran, so the first real UUMO answers arrive in production):
 * - a non-members page with only 1-5 D1 matches must not write: every set is ratio-checked, on the
 *   link's running totals for the run, so a walk that passes page by page still trips;
 * - the YOUTUBE_AVAILABILITY switch stops (off) or neuters (dry-run) every run without a release;
 * - one link's link-level 403 or a network failure after dispatch must not end the whole run;
 * - a page token that cannot be sent, or that YouTube refuses, leaves the walk unjudged without
 *   backing the link off; a walk without totalResults never clears;
 * - the backfill's 200-flag cap is a per-channel total across resumed runs.
 *
 * Added after the PR #1609 review, round 1 (GPT-6 Pro):
 * - a walk that trips, caps or is cut short on a later page must leave nothing flagged, page 1 included
 *   (finding 1); where a unit budget splits backfill runs must not change the verdict (finding 2);
 * - a channel with more than one YouTube link is never fetched or set: S cannot be scoped to one link (finding 3);
 * - a page with more items than its totalResults, or a walk past page 1's, sets nothing (finding 4);
 * - a sibling link's check never stands in for another's (finding 6); the Pacific-day budget pins the cadence
 *   the documented ceiling rests on (finding 8);
 * - no failure between a set and the cursor save can let a resumed backfill pass 200 new flags (finding 9);
 * - a quota refusal that lands after Pacific midnight latches the old day, not the fresh one (finding 10).
 *
 * Added after the internal review of the round-1 fixes:
 * - a walk's trip must outlive the run: page-1 runs (event, daily outside the slice) of a marked link set nothing,
 *   across restarts, until a complete passing walk clears the marker or it expires after 14 days; the state row
 *   stays bounded, a concurrent save is merged, an unreadable row never stops the lane, a dry run writes none;
 * - fewer items than totalResults stops only the clears, never a walk's sets or a backfill link;
 * - a staged walk is judged on its final totals, so its verdict does not depend on the page order;
 * - a set call that failed is reserved by its video ids, so a resumed backfill neither loses nor double counts it.
 *
 * Added after the internal review of fix pass 2:
 * - only a walk's ratio or no_published_at trip on page 2 or later (or on its final totals) marks the link; a
 *   page-1 trip, and any total trip, is that run's verdict only (the next page-1 look judges page 1 again), so a
 *   one-off answer never holds a link's page-1 sets until its weekly walk;
 * - only a passing walk that matched D1 rows and passed a ratio check on its final totals clears a marker;
 * - a held look counts (tripLatched) and logs only when it had something to set;
 * - the marker row is read just before a run's first fetch, so a run that fetches nothing reads nothing.
 *
 * Added after the PR #1609 review, round 2 (GPT-6 Pro):
 * - a marked link is released only by a complete walk: one that lists fewer items than page 1's totalResults (or
 *   carries none) clears nothing and sets nothing, daily or backfill (finding 1);
 * - an empty first page still records the walk's totalResults, so a later page cannot exceed it (finding 2);
 * - a marker another process saves while a page-1 look is in flight still holds that look's sets: the set
 *   statement checks the stored marker itself (finding 3);
 * - a mark changes only its own link's entry in whatever the row holds, so no other process's save can drop it,
 *   and a failed mark ends the run (finding 4).
 *
 * Added after the internal review of the round-2 fixes:
 * - every walk-level trip saves its marker, even when the run's copy shows a fresh one another process has cleared;
 * - a clear removes only the marker the run read (the same `at`): one saved again meanwhile stays, whichever host's
 *   clock stamped it;
 * - a mark that fails still holds the link's page-1 sets in this process, and its next run saves it first;
 * - rows a set wrote are logged and counted even when the re-read after a short set fails.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlatformError, youtubeQuotaDay } from '@tsukimi/platform';
import {
  AVAILABILITY_BOOT_DELAY_MS,
  AVAILABILITY_BOOT_JITTER_MS,
  AVAILABILITY_EVENT_INTERVAL_MS,
  createYouTubeAvailabilityLane,
  pacificDayNumber,
  walkGroup,
  type MembersBackfillCursor,
  type YouTubeAvailabilityStore,
} from './youtube-availability';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
/** 19:00 PST on 2026-11-04: the Pacific quota day is 2026-11-04 until 08:00 UTC. */
const T0 = Date.parse('2026-11-05T03:00:00.000Z');
const NEXT_PACIFIC_DAY = Date.parse('2026-11-05T08:00:00.000Z');

const stamp = (ms: number) => new Date(ms).toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');
const uuid = (prefix: string, n: number) => `${prefix}-0000-4000-8000-${String(n).padStart(12, '0')}`;
/** A link UUID whose walk group is `group` (the first 8 hex digits are the group number). */
const linkIn = (group: number, n: number) => uuid(group.toString(16).padStart(8, '0'), n);
const uc = (n: number) => 'UC' + String(n).padStart(22, '0');
const vid = (n: number) => 'v' + String(n).padStart(10, '0');
const TODAY_GROUP = pacificDayNumber(T0) % 7;
const OTHER_GROUP = (TODAY_GROUP + 1) % 7;

type Phase = 'live' | 'scheduled' | 'ended';
interface Row { rowId: string; channelId: string; videoId: string; flagged: boolean; createdAt: string }
interface Link { linkId: string; channelId: string; channelSlug: string; platformChannelId: string }
type PageEntry = Record<string, unknown> | Error | ((options: { signal?: AbortSignal; onDispatch?: () => void }) => Promise<unknown>);

const page = (ids: string[], o: { next?: string | null; total?: number | null; oldest?: string | null; all?: boolean } = {}) => ({
  noMembers: false as const,
  ids,
  oldestPublishedAt: o.oldest === undefined ? '2026-09-01T00:00:00.000Z' : o.oldest,
  allPublishedAt: o.all ?? true,
  nextPageToken: o.next ?? null,
  totalResults: o.total === undefined ? null : o.total,
});
const absent = (reason = 'playlistNotFound') => ({ noMembers: true as const, reason });
const coded = (code: ConstructorParameters<typeof PlatformError>[2]) => new PlatformError(`fixture ${code}`, undefined, code);
/** A 401/403 as client.ts throws it: code 'unauthorized', the Google error body as the cause. */
const refused = (status: number, reason: string, domain = 'youtube.playlistItem') =>
  new PlatformError(`YouTube unauthorized: ${reason}`, { error: { code: status, errors: [{ domain, reason }] } }, 'unauthorized');

function harness(options: { random?: number; quota?: Record<string, unknown> } = {}) {
  let now = T0;
  const rows: Row[] = [];
  const links: Link[] = [];
  let candidates: Array<{ rowId: string; channelId: string; linkId: string; platformChannelId: string; platformVideoId: string; phase: Phase }> = [];
  const pages = new Map<string, Map<string, PageEntry>>();
  const quota = { unitsUsed: 1_000, backgroundUnitsUsed: 1_000, backgroundLimit: 50_680, limit: 60_000, pct: 0.02,
    mode: 'normal', fetchedAt: T0, usageDate: '2026-11-04', ...options.quota };
  let span = 1_000;
  // The trip-marker state row (public__worker_job_run in D1): its JSON text. Like the D1 statements, markTrip and
  // clearTrip change one link's entry in whatever the row holds now, and setMembers refuses every id of a link whose
  // stored marker is live. The row outlives every lane instance (a restart).
  const tripRow: { state: string | null } = { state: null };
  type Stored = { at: number; until: number; reason: string };
  // Like the SQL: at and until are numbers within ±(2^53 - 1), and the reason is known.
  const inRange = (x: unknown) => typeof x === 'number' && Number.isFinite(x) && Math.abs(x) <= Number.MAX_SAFE_INTEGER;
  const isEntry = (m: unknown): m is Stored => !!m && typeof m === 'object' && !Array.isArray(m)
    && inRange((m as Stored).at) && inRange((m as Stored).until)
    && ['total', 'no_published_at', 'ratio'].includes((m as Stored).reason);
  const storedLinks = (): Record<string, unknown> | null => {
    try {
      const value = JSON.parse(tripRow.state ?? '') as { v?: unknown; links?: unknown };
      return value?.v === 1 && value.links && typeof value.links === 'object' && !Array.isArray(value.links) ? value.links as Record<string, unknown> : null;
    } catch { return null; }
  };
  const liveMarker = (linkId: string, nowMs: number) => { const m = storedLinks()?.[linkId]; return isEntry(m) && m.until > nowMs; };
  const store = {
    selectEventCandidates: vi.fn(async (_now: number, _signal?: AbortSignal) => candidates.map(c => ({ ...c }))),
    selectLinks: vi.fn(async (_signal?: AbortSignal) => links.map(l => ({ ...l }))),
    matchPage: vi.fn(async (channelId: string, ids: readonly string[], _signal?: AbortSignal) => rows
      .filter(r => r.channelId === channelId && ids.includes(r.videoId))
      .map(r => ({ rowId: r.rowId, platformVideoId: r.videoId, isMembersOnly: r.flagged }))),
    spanCount: vi.fn(async (_channelId: string, _since: string, _signal?: AbortSignal) => span),
    setMembers: vi.fn(async (channelId: string, linkId: string, ids: readonly string[], nowMs: number, _signal?: AbortSignal) =>
      liveMarker(linkId, nowMs) ? [] : rows
        .filter(r => r.channelId === channelId && ids.includes(r.videoId) && !r.flagged)
        .map(r => { r.flagged = true; return r.rowId; })),
    selectFlagged: vi.fn(async (channelId: string, _signal?: AbortSignal) => {
      const flagged = rows.filter(r => r.channelId === channelId && r.flagged)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.rowId.localeCompare(b.rowId));
      return { rows: flagged.slice(0, 500).map(r => ({ rowId: r.rowId, platformVideoId: r.videoId, createdAt: r.createdAt })), truncated: flagged.length > 500 };
    }),
    clearMembers: vi.fn(async (channelId: string, rowIds: readonly string[], cutoff: string, _signal?: AbortSignal) => rows
      .filter(r => r.channelId === channelId && rowIds.includes(r.rowId) && r.flagged && r.createdAt < cutoff)
      .map(r => { r.flagged = false; return r.rowId; })),
    readDailyJob: vi.fn(async (_signal?: AbortSignal) => ({ status: 'ok' as const, startedAt: null, finishedAt: null })),
    readTrips: vi.fn(async (_signal?: AbortSignal) => ({ state: tripRow.state })),
    markTrip: vi.fn(async (linkId: string, marker: Stored, nowMs: number, _signal?: AbortSignal) => {
      // Expired and malformed entries are dropped; at most 100 are kept, the latest to expire first.
      const kept = Object.entries(storedLinks() ?? {})
        .filter((e): e is [string, Stored] => e[0] !== linkId && isEntry(e[1]) && e[1].until > nowMs)
        .sort((a, b) => b[1].until - a[1].until || (a[0] < b[0] ? -1 : 1)).slice(0, 99);
      tripRow.state = JSON.stringify({ v: 1, links: { ...Object.fromEntries(kept), [linkId]: marker } });
      return tripRow.state;
    }),
    clearTrip: vi.fn(async (linkId: string, observedAt: number, _signal?: AbortSignal) => {
      const links = storedLinks();
      const m = links?.[linkId];
      if (!links || !isEntry(m) || m.at !== observedAt) return null;
      delete links[linkId];
      tripRow.state = JSON.stringify({ v: 1, links });
      return tripRow.state;
    }),
  } satisfies YouTubeAvailabilityStore;
  const youtube = {
    fetchMembersPage: vi.fn(async (ucId: string, opts: { pageToken?: string; signal?: AbortSignal; onDispatch?: () => void } = {}) => {
      const entry = pages.get(ucId)?.get(opts.pageToken ?? '');
      if (entry === undefined) return absent();
      if (entry instanceof Error) throw entry;
      if (typeof entry === 'function') return entry(opts);
      return entry;
    }),
  };
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const quotaSnapshot = vi.fn(async () => ({ ...quota }));
  const make = () => createYouTubeAvailabilityLane({
    store, youtube: youtube as never, quotaSnapshot: quotaSnapshot as never,
    now: () => now, random: () => options.random ?? 0, log,
  });
  const h = {
    lane: make(), make, store, youtube, log, rows, links, quota, quotaSnapshot,
    get now() { return now; },
    set now(value: number) { now = value; },
    span: (value: number) => { span = value; },
    link(n: number, linkId = uuid('11111111', n), channelId = uuid('22222222', n)) {
      const link = { linkId, channelId, channelSlug: `talent-${n}`, platformChannelId: uc(n) };
      links.push(link);
      return link;
    },
    row(channelId: string, videoId: string, o: { flagged?: boolean; createdAt?: number } = {}) {
      const row = { rowId: uuid('33333333', rows.length + 1), channelId, videoId, flagged: o.flagged ?? false, createdAt: stamp(o.createdAt ?? T0 - 30 * DAY) };
      rows.push(row);
      return row;
    },
    candidate(link: Link, row: Row, phase: Phase) {
      candidates.push({ rowId: row.rowId, channelId: link.channelId, linkId: link.linkId, platformChannelId: link.platformChannelId, platformVideoId: row.videoId, phase });
    },
    clearCandidates() { candidates = []; },
    pages(link: Link, entries: Record<string, PageEntry>) {
      pages.set(link.platformChannelId, new Map(Object.entries(entries)));
    },
    fetched: () => youtube.fetchMembersPage.mock.calls.map(([id, o]) => `${id}:${(o as { pageToken?: string } | undefined)?.pageToken ?? ''}`),
    logged: (msg: string) => [...log.info.mock.calls, ...log.warn.mock.calls, ...log.error.mock.calls].filter(c => c[0] === msg),
    tripRow,
    /** The saved trip markers by link id ({} when the row is absent). */
    markers: (): Record<string, { at: number; until: number; reason: string }> =>
      tripRow.state === null ? {} : (JSON.parse(tripRow.state) as { links: Record<string, { at: number; until: number; reason: string }> }).links,
  };
  return h;
}
type Harness = ReturnType<typeof harness>;

const signal = () => new AbortController().signal;
/** Arm, then move the clock past the boot delay (random 0 means no jitter). */
async function eventRun(h: Harness, lane = h.lane) {
  lane.armEventRuns(h.now - AVAILABILITY_BOOT_DELAY_MS);
  return lane.runEventIfDue(signal());
}
const flagged = (h: Harness) => h.rows.filter(r => r.flagged).map(r => r.videoId).sort();
/** A backfill cursor entry's hold on its channel's 200: the sets it counted plus the ids of a set not yet acknowledged. */
const reserved = (entry: { newFlags: number; pending?: readonly string[] }) => entry.newFlags + (entry.pending?.length ?? 0);

/** The breaker's spans by `since` stamp: the oldest publish times of the three-page feeds below. */
const FEED_OLDEST = ['2026-10-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z'] as const;
/**
 * Three pages of `perPage` unflagged D1 rows each ('' -> p2 -> p3), oldest publish times Oct 1, Sep 1 and Aug 1,
 * and spanCount answering `spans` for those stamps. [9, 14, 19] with 5 a page is the review's rising feed: each
 * page alone passes (5/9, 5/14, 5/19) but the walk's totals trip at page 2 (10/14). [30, 45, 60] passes throughout.
 */
function threePageFeed(h: Harness, link: Link, spans: readonly [number, number, number], o: { perPage?: number; base?: number; total?: number | null } = {}) {
  const perPage = o.perPage ?? 5, base = o.base ?? 600;
  const ids = Array.from({ length: 3 * perPage }, (_, i) => vid(base + i));
  for (const id of ids) h.row(link.channelId, id);
  const bySince = new Map(FEED_OLDEST.map((at, i) => [stamp(Date.parse(at)), spans[i]!]));
  h.store.spanCount.mockImplementation(async (_channelId: string, since: string) => bySince.get(since) ?? 0);
  h.pages(link, {
    '': page(ids.slice(0, perPage), { next: 'p2', oldest: FEED_OLDEST[0], total: o.total }),
    p2: page(ids.slice(perPage, 2 * perPage), { next: 'p3', oldest: FEED_OLDEST[1] }),
    p3: page(ids.slice(2 * perPage), { oldest: FEED_OLDEST[2] }),
  });
  return ids;
}
const RISING = [9, 14, 19] as const, PASSING = [30, 45, 60] as const;
/** `pages` playlist pages of 50 unflagged D1 rows each ('' -> p1 -> ...), with a span large enough to pass. Rows
 *  that exist already are kept, so a second call grows the playlist. */
function fifties(h: Harness, link: Link, pages: number, base = 3000) {
  const ids = Array.from({ length: 50 * pages }, (_, i) => vid(base + i));
  for (const id of ids) if (!h.rows.some(r => r.videoId === id)) h.row(link.channelId, id);
  h.span(100_000);
  h.pages(link, Object.fromEntries(Array.from({ length: pages }, (_, p) =>
    [p === 0 ? '' : `p${p}`, page(ids.slice(p * 50, p * 50 + 50), { next: p < pages - 1 ? `p${p + 1}` : null })])));
  return ids;
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe('helpers', () => {
  it('walk groups hash the link UUID and the day number follows the Pacific day', () => {
    expect(walkGroup('00000003-0000-4000-8000-000000000001')).toBe(3);
    expect(walkGroup('0000000a-0000-4000-8000-000000000001')).toBe(10 % 7);
    expect(pacificDayNumber(NEXT_PACIFIC_DAY - 1) + 1).toBe(pacificDayNumber(NEXT_PACIFIC_DAY));
    expect(pacificDayNumber(T0)).toBe(pacificDayNumber(Date.parse('2026-11-04T08:00:00.000Z')));
  });
});

describe('timing', () => {
  it('an unarmed lane is never due and makes no call', async () => {
    const h = harness();
    expect(h.lane.isEventRunDue(T0 + 10 * DAY)).toBe(false);
    expect(await h.lane.runEventIfDue(signal())).toBeNull();
    expect(h.quotaSnapshot).not.toHaveBeenCalled();
    expect(h.store.selectEventCandidates).not.toHaveBeenCalled();
  });

  it('is due only after boot + 30 min + jitter, then 30 min after each start', async () => {
    const h = harness({ random: 0.5 });
    h.lane.armEventRuns(T0);
    const due = T0 + AVAILABILITY_BOOT_DELAY_MS + Math.floor(0.5 * AVAILABILITY_BOOT_JITTER_MS);
    expect(h.lane.isEventRunDue(due - 1)).toBe(false);
    expect(h.lane.isEventRunDue(due)).toBe(true);
    h.now = due - 1;
    expect(await h.lane.runEventIfDue(signal())).toBeNull();
    h.now = due + 5_000;
    expect(await h.lane.runEventIfDue(signal())).toMatchObject({ mode: 'event', ended: null });
    expect(h.lane.isEventRunDue(due + 5_000 + AVAILABILITY_EVENT_INTERVAL_MS - 1)).toBe(false);
    expect(h.lane.isEventRunDue(due + 5_000 + AVAILABILITY_EVENT_INTERVAL_MS)).toBe(true);
  });

  it('single flight: while a run is in flight it is not due and a call resolves null', async () => {
    const h = harness();
    let release!: () => void;
    h.store.selectEventCandidates.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve([]); }));
    h.lane.armEventRuns(T0 - AVAILABILITY_BOOT_DELAY_MS);
    const first = h.lane.runEventIfDue(signal());
    await vi.waitFor(() => expect(h.store.selectEventCandidates).toHaveBeenCalledTimes(1));
    h.now = T0 + DAY;
    expect(h.lane.isEventRunDue()).toBe(false);
    expect(await h.lane.runEventIfDue(signal())).toBeNull();
    release();
    expect(await first).toMatchObject({ ended: null });
    expect(h.lane.isEventRunDue()).toBe(true);
    expect(h.store.selectEventCandidates).toHaveBeenCalledTimes(1);
  });

  it('the 120 s deadline aborts a hung run and releases single flight', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const h = harness();
    const link = h.link(1);
    h.candidate(link, h.row(link.channelId, vid(1)), 'live');
    // The provider never answers and ignores the abort signal.
    h.pages(link, { '': () => new Promise(() => {}) });
    h.lane.armEventRuns(T0 - AVAILABILITY_BOOT_DELAY_MS);
    const run = h.lane.runEventIfDue(signal());
    await vi.advanceTimersByTimeAsync(119_000);
    expect(h.lane.isEventRunDue(T0 + DAY)).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await run).toMatchObject({ ended: { reason: 'aborted' } });
    expect(h.lane.isEventRunDue(T0 + AVAILABILITY_EVENT_INTERVAL_MS)).toBe(true);
    expect(h.logged('availability: run ended')).toHaveLength(1);
  });
});

describe('gate', () => {
  it.each([
    ['mode live-only', { mode: 'live-only' }],
    ['mode stop', { mode: 'stop' }],
    ['a background ratio of exactly 0.75', { backgroundUnitsUsed: 0.75 * 50_680 }],
    ['an Infinity usage reading', { backgroundUnitsUsed: Infinity }],
    ['a zero background limit', { backgroundLimit: 0 }],
    ['a NaN usage reading', { backgroundUnitsUsed: NaN }],
  ])('%s makes 0 calls', async (_label, quota) => {
    const h = harness({ quota });
    const link = h.link(1);
    h.candidate(link, h.row(link.channelId, vid(1)), 'live');
    for (const run of [() => eventRun(h), () => h.lane.run('daily', { signal: signal() }), () => h.lane.run('backfill-members', { signal: signal() })]) {
      expect(await run()).toMatchObject({ skipped: 'gate', units: 0, ended: null });
    }
    expect(h.youtube.fetchMembersPage).not.toHaveBeenCalled();
    expect(h.store.selectEventCandidates).not.toHaveBeenCalled();
    expect(h.store.selectLinks).not.toHaveBeenCalled();
  });

  it('quota_exceeded latches the lane until the next Pacific day', async () => {
    const h = harness();
    const a = h.link(1), b = h.link(2);
    h.pages(a, { '': coded('quota_exceeded') });
    h.pages(b, { '': page([]) });
    const first = await h.lane.run('daily', { signal: signal() });
    expect(first.ended).toMatchObject({ reason: 'quota_exceeded' });
    expect(h.fetched()).toEqual([`${a.platformChannelId}:`]);
    h.now = NEXT_PACIFIC_DAY - 1;
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ skipped: 'latched', units: 0 });
    expect(h.quotaSnapshot).toHaveBeenCalledTimes(1);
    expect(h.youtube.fetchMembersPage).toHaveBeenCalledTimes(1);
    h.now = NEXT_PACIFIC_DAY;
    h.pages(a, { '': page([]) });
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ skipped: null, ended: null, units: 2 });
  });

  // Review round 1, finding 10: the refusal belongs to the Pacific day the request started on.
  it.each([
    ['Google’s 403 after dispatch', true],
    ['an admission denial before dispatch', false],
  ])('a quota_exceeded answer that lands after Pacific midnight latches the old day, not the fresh one (%s)', async (_label, dispatch) => {
    const h = harness();
    const a = h.link(1);
    h.now = NEXT_PACIFIC_DAY - 1_000;
    h.pages(a, { '': async ({ onDispatch }) => { if (dispatch) onDispatch?.(); h.now = NEXT_PACIFIC_DAY + 1_000; throw coded('quota_exceeded'); } });
    expect((await h.lane.run('daily', { signal: signal() })).ended).toMatchObject({ reason: 'quota_exceeded' });
    h.now = NEXT_PACIFIC_DAY + MIN;
    h.pages(a, { '': page([]) });
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ skipped: null, ended: null, units: 1 });
    expect(h.youtube.fetchMembersPage).toHaveBeenCalledTimes(2);
  });

  it('a refusal for a request that started after Pacific midnight still latches the fresh day', async () => {
    const h = harness();
    const a = h.link(1);
    h.now = NEXT_PACIFIC_DAY + 500;
    h.pages(a, { '': coded('quota_exceeded') });
    expect((await h.lane.run('daily', { signal: signal() })).ended).toMatchObject({ reason: 'quota_exceeded' });
    h.now = NEXT_PACIFIC_DAY + MIN;
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ skipped: 'latched', units: 0 });
  });
});

describe('YOUTUBE_AVAILABILITY switch (no release needed to stop the lane)', () => {
  function setup() {
    const h = harness();
    const link = h.link(1, linkIn(TODAY_GROUP, 1));
    h.row(link.channelId, vid(1));
    h.row(link.channelId, vid(9), { flagged: true });
    h.candidate(link, h.rows[0]!, 'live');
    h.pages(link, { '': page([vid(1)], { total: 1 }) });
    return { h, link };
  }

  it.each([['off'], ['OFF'], [' off '], ['of'], ['false']])('%j skips every mode before any read or call', async (value) => {
    vi.stubEnv('YOUTUBE_AVAILABILITY', value);
    const { h } = setup();
    for (const run of [() => eventRun(h), () => h.lane.run('daily', { signal: signal() }), () => h.lane.run('backfill-members', { signal: signal() })]) {
      expect(await run()).toMatchObject({ skipped: 'disabled', units: 0, set: 0, cleared: 0, ended: null });
    }
    await expect(h.lane.runDaily({ signal: signal() })).resolves.toMatchObject({ skipped: 'disabled' });
    expect(h.quotaSnapshot).not.toHaveBeenCalled();
    expect(h.store.selectEventCandidates).not.toHaveBeenCalled();
    expect(h.store.selectLinks).not.toHaveBeenCalled();
    expect(h.youtube.fetchMembersPage).not.toHaveBeenCalled();
    // An unrecognised value is fail-safe (off) and says so.
    expect(h.logged('availability: unknown YOUTUBE_AVAILABILITY value; the lane stays off').length > 0).toBe(!['off', 'OFF', ' off '].includes(value));
  });

  it('dry-run forces a dry run: reads and calls run, nothing is written', async () => {
    vi.stubEnv('YOUTUBE_AVAILABILITY', 'dry-run');
    const { h } = setup();
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ dryRun: true, set: 1, cleared: 1, units: 1 });
    expect(h.store.setMembers).not.toHaveBeenCalled();
    expect(h.store.clearMembers).not.toHaveBeenCalled();
    expect(h.lane.takeChanged()).toBe(0);
    expect(flagged(h)).toEqual([vid(9)]);
  });

  it.each([[undefined], [''], ['on'], ['ON']])('%j runs normally', async (value) => {
    if (value !== undefined) vi.stubEnv('YOUTUBE_AVAILABILITY', value);
    const { h } = setup();
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ skipped: null, dryRun: false, set: 1, cleared: 1 });
  });
});

describe('ending errors and backoff', () => {
  it.each([
    ['an admission error (a plain Error before dispatch)', () => new Error('Unknown admission outcome; do not retry'), 'admission'],
    ['unauthorized with no readable reason', () => coded('unauthorized'), 'unauthorized'],
    ['a 401', () => refused(401, 'unauthorized', 'global'), 'unauthorized'],
    ['403 accessNotConfigured', () => refused(403, 'accessNotConfigured', 'usageLimits'), 'unauthorized'],
    ['403 ipRefererBlocked', () => refused(403, 'ipRefererBlocked', 'usageLimits'), 'unauthorized'],
    ['403 in the usageLimits domain', () => refused(403, 'dailyLimitExceeded', 'usageLimits'), 'unauthorized'],
    ['transport_unhealthy', () => coded('transport_unhealthy'), 'transport'],
  ])('%s ends the run, logs it and never rejects', async (_label, error, reason) => {
    const h = harness();
    const a = h.link(1), b = h.link(2);
    h.pages(a, { '': error() });
    h.pages(b, { '': page([]) });
    const result = await h.lane.run('daily', { signal: signal() });
    expect(result.ended).toMatchObject({ reason });
    expect(h.youtube.fetchMembersPage).toHaveBeenCalledTimes(1);
    expect(h.logged('availability: run ended')).toHaveLength(1);
    expect(h.log.error).toHaveBeenCalledWith('availability: run ended', expect.anything(), expect.objectContaining({ mode: 'daily', reason }));
    expect(h.logged('availability: swept')).toHaveLength(1);
  });

  it('a store error ends the run as database and never rejects', async () => {
    const h = harness();
    const a = h.link(1);
    h.pages(a, { '': page([vid(1)]) });
    h.store.matchPage.mockRejectedValueOnce(new Error('D1 remote operation failed'));
    expect((await h.lane.run('daily', { signal: signal() })).ended).toMatchObject({ reason: 'database' });
    h.store.selectLinks.mockRejectedValueOnce(new Error('More than 100 links'));
    expect((await h.lane.run('daily', { signal: signal() })).ended).toMatchObject({ reason: 'database' });
    h.quotaSnapshot.mockRejectedValueOnce(new Error('ledger read failed'));
    expect((await h.lane.run('daily', { signal: signal() })).ended).toMatchObject({ reason: 'database' });
  });

  it.each([['rate_limited'], ['bad_request'], ['no code'], ['unknown']] as const)(
    '%s backs that link off and the run goes on to the next link', async (code) => {
      const h = harness();
      const a = h.link(1), b = h.link(2);
      h.pages(a, { '': coded(code === 'no code' ? undefined : code) });
      h.pages(b, { '': page([]) });
      const result = await h.lane.run('daily', { signal: signal() });
      expect(result).toMatchObject({ ended: null, backedOff: 1, units: 2 });
      expect(h.fetched()).toEqual([`${a.platformChannelId}:`, `${b.platformChannelId}:`]);
      // Backed off for 30 min: skipped, then retried; a second failure doubles it.
      h.now = T0 + 29 * MIN;
      expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ backedOff: 1, units: 1 });
      h.now = T0 + 30 * MIN;
      await h.lane.run('daily', { signal: signal() });
      expect(h.youtube.fetchMembersPage).toHaveBeenCalledTimes(5);
      h.now = T0 + 30 * MIN + 59 * MIN;
      await h.lane.run('daily', { signal: signal() });
      expect(h.fetched().filter(f => f.startsWith(a.platformChannelId))).toHaveLength(2);
      h.now = T0 + 30 * MIN + 60 * MIN;
      h.pages(a, { '': page([]) });
      await h.lane.run('daily', { signal: signal() });
      expect(h.fetched().filter(f => f.startsWith(a.platformChannelId))).toHaveLength(3);
      // A success resets the count: the next failure backs off 30 min again.
      h.pages(a, { '': coded('rate_limited') });
      await h.lane.run('daily', { signal: signal() });
      h.now += 30 * MIN;
      await h.lane.run('daily', { signal: signal() });
      expect(h.fetched().filter(f => f.startsWith(a.platformChannelId))).toHaveLength(5);
    });

  it('a link-level 403 backs off only that link: links 3 and 4 still run; a second link refused in the same run ends it', async () => {
    const h = harness();
    const links = [1, 2, 3, 4].map(n => h.link(n));
    for (const link of links) h.pages(link, { '': page([]) });
    h.pages(links[1]!, { '': refused(403, 'forbidden', 'global') });
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ ended: null, backedOff: 1, units: 4 });
    expect(h.fetched()).toEqual(links.map(l => `${l.platformChannelId}:`));
    expect(h.logged('availability: link backed off')[0]?.[1]).toMatchObject({ linkId: links[1]!.linkId, code: 'unauthorized' });
    // Two different links refused: the key, not a playlist, is the likelier cause.
    const fresh = harness();
    const more = [1, 2, 3, 4].map(n => fresh.link(n));
    for (const link of more) fresh.pages(link, { '': page([]) });
    fresh.pages(more[1]!, { '': refused(403, 'forbidden', 'global') });
    fresh.pages(more[2]!, { '': refused(403, 'channelClosed', 'youtube.channel') });
    expect(await fresh.lane.run('daily', { signal: signal() })).toMatchObject({ ended: { reason: 'unauthorized' }, units: 3 });
    expect(fresh.fetched()).toEqual(more.slice(0, 3).map(l => `${l.platformChannelId}:`));
  });

  it('a plain error after dispatch (a network failure) backs the link off and the run goes on', async () => {
    const h = harness();
    const a = h.link(1), b = h.link(2);
    h.pages(a, { '': async (opts: { onDispatch?: () => void }) => { opts.onDispatch?.(); throw new TypeError('fetch failed'); } });
    h.pages(b, { '': page([]) });
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ ended: null, backedOff: 1, units: 2 });
    expect(h.fetched()).toEqual([`${a.platformChannelId}:`, `${b.platformChannelId}:`]);
    expect(h.logged('availability: link backed off')[0]?.[1]).toMatchObject({ linkId: a.linkId, code: null, error: 'fetch failed' });
  });

  it('an aborted signal ends the run as aborted before any call', async () => {
    const h = harness();
    h.link(1);
    const ctrl = new AbortController();
    ctrl.abort();
    expect(await h.lane.run('daily', { signal: ctrl.signal })).toMatchObject({ ended: { reason: 'aborted' }, units: 0 });
    expect(h.quotaSnapshot).not.toHaveBeenCalled();
  });
});

describe('event run', () => {
  it('takes at most 8 links, in candidate order (live, scheduled, ended)', async () => {
    const h = harness();
    const phases: Phase[] = ['live', 'live', 'live', 'scheduled', 'scheduled', 'scheduled', 'ended', 'ended', 'ended', 'ended'];
    const links = phases.map((phase, i) => {
      const link = h.link(i + 1);
      h.candidate(link, h.row(link.channelId, vid(i + 1)), phase);
      h.pages(link, { '': page([]) });
      return link;
    });
    const result = await eventRun(h);
    expect(result).toMatchObject({ links: 8, units: 8, ended: null });
    expect(h.fetched()).toEqual(links.slice(0, 8).map(l => `${l.platformChannelId}:`));
  });

  it('groups due pairs by link and marks them checked on success, no members and a breaker trip, not on an error', async () => {
    const h = harness();
    const ok = h.link(1), none = h.link(2), trip = h.link(3), failing = h.link(4);
    const okRow = h.row(ok.channelId, vid(1));
    h.candidate(ok, okRow, 'live');
    h.candidate(ok, h.row(ok.channelId, vid(2)), 'ended');
    h.candidate(none, h.row(none.channelId, vid(3)), 'live');
    const tripIds = Array.from({ length: 6 }, (_, i) => vid(100 + i));
    for (const id of tripIds) h.row(trip.channelId, id);
    h.candidate(trip, h.rows.find(r => r.videoId === tripIds[0])!, 'scheduled');
    h.candidate(failing, h.row(failing.channelId, vid(4)), 'ended');
    h.pages(ok, { '': page([vid(9)]) });
    h.pages(none, { '': absent() });
    h.pages(trip, { '': page(tripIds, { oldest: null }) });
    h.pages(failing, { '': coded('rate_limited') });
    expect(await eventRun(h)).toMatchObject({ units: 4, noMembers: 1, breakers: 1, backedOff: 1, ended: null });
    expect(h.fetched()).toHaveLength(4);
    // 30 min later: only the link whose fetch failed is due again (its backoff has ended).
    h.now += AVAILABILITY_EVENT_INTERVAL_MS;
    expect(await h.lane.runEventIfDue(signal())).toMatchObject({ units: 1 });
    expect(h.fetched().at(-1)).toBe(`${failing.platformChannelId}:`);
    // A restart forgets what was checked and re-checks (the no-members cache is per process too).
    const restarted = h.make();
    await eventRun(h, restarted);
    expect(h.fetched()).toHaveLength(5 + 4);
  });

  it('sets an ended-phase candidate listed on page 1 (a public archive made members-only later)', async () => {
    const h = harness();
    const link = h.link(1);
    const archive = h.row(link.channelId, vid(1));
    h.candidate(link, archive, 'ended');
    h.pages(link, { '': page([vid(1), vid(50)]) });
    const result = await eventRun(h);
    expect(result).toMatchObject({ matched: 1, set: 1, uumoNotInD1: 1 });
    expect(h.store.setMembers).toHaveBeenCalledWith(link.channelId, link.linkId, [vid(1)], T0, expect.anything());
    expect(flagged(h)).toEqual([vid(1)]);
    expect(h.lane.takeChanged()).toBe(1);
    // Every set is logged per row, like a clear, so a false flag can be found and reverted.
    expect(h.logged('availability: members set').map(c => c[1])).toEqual([
      { mode: 'event', linkId: link.linkId, channelId: link.channelId, rowId: archive.rowId, platformVideoId: vid(1) }]);
  });

  it('a live candidate on an uploads-like page (its only D1 match, a span of 1) is not set', async () => {
    const h = harness();
    const link = h.link(1);
    const liveRow = h.row(link.channelId, vid(1));
    h.candidate(link, liveRow, 'live');
    h.span(1);
    h.pages(link, { '': page([vid(1), vid(50), vid(51)]) });
    expect(await eventRun(h)).toMatchObject({ matched: 1, set: 0, breakers: 1 });
    expect(h.store.spanCount).toHaveBeenCalledTimes(1);
    expect(h.store.setMembers).not.toHaveBeenCalled();
    expect(liveRow.flagged).toBe(false);
  });

  it('a candidate absent from page 1 is neither set nor cleared (the playlist may lag)', async () => {
    const h = harness();
    const link = h.link(1);
    h.candidate(link, h.row(link.channelId, vid(1)), 'live');
    h.row(link.channelId, vid(2), { flagged: true });
    h.pages(link, { '': page([vid(3)]) });
    expect(await eventRun(h)).toMatchObject({ set: 0, cleared: 0, uumoNotInD1: 1 });
    expect(h.store.setMembers).not.toHaveBeenCalled();
    expect(h.store.clearMembers).not.toHaveBeenCalled();
    expect(h.store.selectFlagged).not.toHaveBeenCalled();
    expect(flagged(h)).toEqual([vid(2)]);
  });

  // Review round 1, finding 6: checked marks are keyed rowId:linkId:phase, so one sibling link's look never
  // stands in for the other's. Written first as "the second sibling is fetched on the next run" (it failed at
  // bf6f3150 with units 0); finding 3 now skips every link of such a channel before any fetch, so what is left
  // to pin is that the skip marks nothing checked and takes no slot.
  it('sibling links straddling the 8-link cap are both skipped, take no slot and are not marked checked', async () => {
    const h = harness();
    for (let n = 1; n <= 7; n++) { const l = h.link(n); h.candidate(l, h.row(l.channelId, vid(n)), 'live'); h.pages(l, { '': page([]) }); }
    const a = h.link(8), b = h.link(9, uuid('11111111', 9), a.channelId);
    const shared = h.row(a.channelId, vid(500));
    h.candidate(a, shared, 'live');
    h.candidate(b, shared, 'live');
    const late = h.link(10);
    h.candidate(late, h.row(late.channelId, vid(10)), 'live');
    h.pages(late, { '': page([]) });
    h.pages(b, { '': page([vid(500)]) });
    expect(await eventRun(h)).toMatchObject({ units: 8, multiLinkSkipped: 2, set: 0 });
    expect(h.fetched().at(-1)).toBe(`${late.platformChannelId}:`);
    h.now += AVAILABILITY_EVENT_INTERVAL_MS;
    expect(await h.lane.runEventIfDue(signal())).toMatchObject({ units: 0, multiLinkSkipped: 2 });
    expect(shared.flagged).toBe(false);
  });

  it('skips cached no-members links and counts them', async () => {
    const h = harness();
    const link = h.link(1);
    h.candidate(link, h.row(link.channelId, vid(1)), 'live');
    h.pages(link, { '': absent('playlistItemsNotAccessible') });
    await eventRun(h);
    h.clearCandidates();
    h.candidate(link, h.row(link.channelId, vid(2)), 'live');
    h.now += AVAILABILITY_EVENT_INTERVAL_MS;
    expect(await h.lane.runEventIfDue(signal())).toMatchObject({ cachedSkipped: 1, units: 0 });
  });
});

describe('ratio breaker', () => {
  const six = Array.from({ length: 10 }, (_, i) => vid(200 + i));
  function uploadsLike(span: number, ids = six, oldest: string | null = '2026-09-01T00:00:00.000Z') {
    const h = harness();
    const link = h.link(1);
    for (const id of ids) h.row(link.channelId, id);
    h.span(span);
    h.pages(link, { '': page(ids, { oldest }) });
    return { h, link };
  }

  it('an uploads-like page (M >= 6 and M > 0.6·S) writes nothing', async () => {
    const { h, link } = uploadsLike(12);
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ breakers: 1, set: 0, matched: 10 });
    expect(h.store.spanCount).toHaveBeenCalledWith(link.channelId, '2026-09-01T00:00:00.000000Z', expect.anything());
    expect(h.store.setMembers).not.toHaveBeenCalled();
    expect(h.logged('availability: members breaker')[0]?.[1]).toMatchObject({ linkId: link.linkId, matched: 10, span: 12, items: 10 });
  });

  it('M >= 6 with no videoPublishedAt on the page writes nothing and needs no span count', async () => {
    const { h } = uploadsLike(10_000, six, null);
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ breakers: 1, set: 0 });
    expect(h.store.spanCount).not.toHaveBeenCalled();
    expect(h.store.setMembers).not.toHaveBeenCalled();
  });

  it('a page within the ratio sets, after one span count, whatever M is', async () => {
    const big = uploadsLike(17);
    expect(await big.h.lane.run('daily', { signal: signal() })).toMatchObject({ breakers: 0, set: 10 });
    const five = uploadsLike(9, six.slice(0, 5));
    expect(await five.h.lane.run('daily', { signal: signal() })).toMatchObject({ breakers: 0, set: 5 });
    expect(five.h.store.spanCount).toHaveBeenCalledTimes(1);
  });

  it.each([[1, 1], [3, 3], [5, 5], [5, 8]])('M = %i unflagged matches over a span of %i writes nothing', async (m, span) => {
    const { h } = uploadsLike(span, six.slice(0, m));
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ breakers: 1, set: 0, matched: m });
    expect(h.store.setMembers).not.toHaveBeenCalled();
  });

  it('unflagged matches on a page with no videoPublishedAt write nothing whatever M, with no span count', async () => {
    const { h } = uploadsLike(10_000, six.slice(0, 2), null);
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ breakers: 1, set: 0 });
    expect(h.store.spanCount).not.toHaveBeenCalled();
  });

  it('a page whose matches are all flagged already writes nothing and needs no span count', async () => {
    const { h } = uploadsLike(1);
    for (const row of h.rows) row.flagged = true;
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ breakers: 0, set: 0, matched: 10 });
    expect(h.store.spanCount).not.toHaveBeenCalled();
  });

  // Review round 1, finding 1: a walk's sets wait for the whole walk, so a later trip leaves nothing flagged.
  it('checks the link’s running totals: an uploads-like walk that passes page by page trips at page 2 and writes nothing', async () => {
    const h = harness();
    const link = h.link(1);
    threePageFeed(h, link, RISING);
    // Per page 5/9, 5/14 and 5/19 all pass; the totals 5/9 pass, then 10/14 trips.
    const result = await h.lane.run('backfill-members', { signal: signal() });
    expect(result).toMatchObject({ set: 0, breakers: 1, walksUnjudged: 1, pages: 2 });
    expect(h.store.setMembers).not.toHaveBeenCalled();
    expect(flagged(h)).toEqual([]);
    expect(h.logged('availability: members breaker')[0]?.[1]).toMatchObject({ matched: 10, pageMatched: 5, span: 14, reason: 'ratio' });
  });

  it('the daily walk of today’s slice holds page 1’s sets too: the same feed writes nothing', async () => {
    const h = harness();
    const link = h.link(1, linkIn(TODAY_GROUP, 1));
    threePageFeed(h, link, RISING);
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ set: 0, breakers: 1, walksUnjudged: 1, pages: 2 });
    expect(h.store.setMembers).not.toHaveBeenCalled();
    expect(flagged(h)).toEqual([]);
  });

  it('a walk of today’s slice that passes throughout sets every page’s rows, after its last fetch', async () => {
    const h = harness();
    const link = h.link(1, linkIn(TODAY_GROUP, 1));
    const ids = threePageFeed(h, link, PASSING);
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ set: 15, breakers: 0, pages: 3 });
    expect(flagged(h)).toEqual([...ids].sort());
    expect(h.store.setMembers).toHaveBeenCalledTimes(1);
    expect(h.store.setMembers.mock.invocationCallOrder[0]!).toBeGreaterThan(h.youtube.fetchMembersPage.mock.invocationCallOrder.at(-1)!);
  });

  // Internal review of the round-1 fixes (P3): judge() checks the ratio only on pages with fresh rows, so a walk
  // whose later pages carry only rows that are flagged already was committed on totals it never checked. Before a
  // commit the walk's final totals are checked once more, so the verdict no longer depends on the page order.
  /** Five unflagged rows (published from Oct 1, span 9) and six flagged ones (from Sep 1, span 14): 11/14 trips. */
  function flaggedTail(h: Harness, link: Link, order: 'fresh first' | 'flagged first') {
    const fresh = Array.from({ length: 5 }, (_, i) => vid(800 + i));
    const done = Array.from({ length: 6 }, (_, i) => vid(820 + i));
    for (const id of fresh) h.row(link.channelId, id);
    for (const id of done) h.row(link.channelId, id, { flagged: true });
    const spans = new Map([[stamp(Date.parse(FEED_OLDEST[0])), 9], [stamp(Date.parse(FEED_OLDEST[1])), 14]]);
    h.store.spanCount.mockImplementation(async (_channelId: string, since: string) => spans.get(since) ?? 0);
    const pageOf = (ids: string[], o: { next?: string; total?: number }) => page(ids, { ...o, oldest: ids === fresh ? FEED_OLDEST[0] : FEED_OLDEST[1] });
    const [first, second] = order === 'fresh first' ? [fresh, done] : [done, fresh];
    h.pages(link, { '': pageOf(first, { next: 'p2', total: 11 }), p2: pageOf(second, {}) });
  }

  it.each([
    ['backfill-members', 'fresh first'], ['backfill-members', 'flagged first'], ['daily', 'fresh first'], ['daily', 'flagged first'],
  ] as const)('%s, %s: a walk whose final totals fail the ratio (11 of 14) writes nothing', async (mode, order) => {
    const h = harness();
    const link = h.link(1, linkIn(TODAY_GROUP, 1));
    flaggedTail(h, link, order);
    expect(await h.lane.run(mode, { signal: signal() })).toMatchObject({ set: 0, breakers: 1, pages: 2, cleared: 0 });
    expect(h.store.setMembers).not.toHaveBeenCalled();
    expect(flagged(h)).toHaveLength(6);
    expect(h.logged('availability: members breaker')[0]?.[1]).toMatchObject({ reason: 'ratio', matched: 11, span: 14 });
  });

  it('a walk whose last ratio check saw its final totals needs no extra span count', async () => {
    const h = harness();
    const link = h.link(1, linkIn(TODAY_GROUP, 1));
    threePageFeed(h, link, PASSING);
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ set: 15, breakers: 0 });
    expect(h.store.spanCount).toHaveBeenCalledTimes(3);
  });

  it('a slice walk the remaining units cannot finish is not started, and its page 1 writes nothing', async () => {
    const h = harness();
    const link = h.link(1, linkIn(TODAY_GROUP, 1));
    threePageFeed(h, link, PASSING);
    expect(await h.lane.run('daily', { signal: signal(), maxUnits: 19 }))
      .toMatchObject({ units: 1, set: 0, walksUnjudged: 1, stoppedAtMaxUnits: true, ended: null });
    expect(h.fetched()).toEqual([`${link.platformChannelId}:`]);
    expect(h.logged('availability: walk unjudged')[0]?.[1]).toMatchObject({ why: 'max_units' });
    expect(await h.lane.run('daily', { signal: signal(), maxUnits: 20 })).toMatchObject({ units: 3, set: 15 });
  });

  it.each([
    ['daily', 'rate_limited on page 2', TODAY_GROUP],
    ['daily', 'a D1 error matching page 2', TODAY_GROUP],
    ['backfill-members', 'rate_limited on page 2', OTHER_GROUP],
    ['backfill-members', 'a D1 error matching page 2', OTHER_GROUP],
  ] as const)('%s: a walk cut short by %s writes nothing', async (mode, cut, group) => {
    const h = harness();
    const link = h.link(1, linkIn(group, 1));
    threePageFeed(h, link, PASSING);
    if (cut === 'rate_limited on page 2') h.pages(link, { '': page(h.rows.slice(0, 5).map(r => r.videoId), { next: 'p2', oldest: FEED_OLDEST[0] }), p2: coded('rate_limited') });
    else h.store.matchPage.mockImplementationOnce(h.store.matchPage.getMockImplementation()!).mockRejectedValueOnce(new Error('D1 remote operation failed'));
    const cursor: MembersBackfillCursor = { version: 2, links: {} };
    const result = await h.lane.run(mode, { signal: signal(), ...(mode === 'backfill-members' ? { cursor } : {}) });
    expect(result).toMatchObject({ set: 0, ...(cut === 'rate_limited on page 2' ? { backedOff: 1, ended: null } : { ended: { reason: 'database' } }) });
    expect(h.store.setMembers).not.toHaveBeenCalled();
    expect(flagged(h)).toEqual([]);
    // The backfill leaves the link unfinished: the next run starts it at page 1 again.
    if (mode === 'backfill-members') expect(cursor.links[link.linkId]).toEqual({ done: false, newFlags: 0 });
  });

  it('a span count that is not a number trips the breaker', async () => {
    const { h } = uploadsLike(NaN);
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ breakers: 1, set: 0 });
  });

  it('logs the breaker at most once an hour per link', async () => {
    const { h } = uploadsLike(12);
    await h.lane.run('daily', { signal: signal() });
    h.now += 59 * MIN;
    await h.lane.run('daily', { signal: signal() });
    expect(h.logged('availability: members breaker')).toHaveLength(1);
    h.now += 61 * MIN;
    await h.lane.run('daily', { signal: signal() });
    expect(h.logged('availability: members breaker')).toHaveLength(2);
  });
});

// Review round 1, finding 3: the span S counts every YouTube row of the channel, and a row does not record its
// link, so one link's M cannot be judged against it. A channel with more than one YouTube link (or an unknown
// count) is skipped before any fetch, in every mode.
describe('channels with more than one YouTube link', () => {
  const twenty = Array.from({ length: 20 }, (_, i) => vid(700 + i));
  function twoLinks(h: Harness, groups: [number, number] = [TODAY_GROUP, TODAY_GROUP]) {
    const a = h.link(1, linkIn(groups[0], 1)), b = h.link(2, linkIn(groups[1], 2), a.channelId);
    b.channelSlug = a.channelSlug; // the slug belongs to the channel
    for (const id of twenty) h.row(a.channelId, id);
    // Each link's UUMO answer is its own uploads: 10 of the channel's 20 rows, 10/20 = 0.5 per link.
    h.span(20);
    h.pages(a, { '': page(twenty.slice(0, 10)) });
    h.pages(b, { '': page(twenty.slice(10)) });
    return { a, b };
  }
  const skipped = (h: Harness) => h.logged('availability: link skipped').map(c => c[1]);

  it('daily: neither link is fetched or set; a single-link channel still sets', async () => {
    const h = harness();
    const { a, b } = twoLinks(h);
    const control = h.link(3);
    h.row(control.channelId, vid(1));
    h.pages(control, { '': page([vid(1)]) });
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ multiLinkSkipped: 2, set: 1, units: 1, breakers: 0 });
    expect(h.fetched()).toEqual([`${control.platformChannelId}:`]);
    expect(h.store.setMembers.mock.calls.some(([channelId]) => channelId === a.channelId)).toBe(false);
    expect(flagged(h)).toEqual([vid(1)]);
    expect(skipped(h)).toEqual([a, b].map(l => ({ mode: 'daily', linkId: l.linkId, channelId: a.channelId, reason: 'multi_link', links: 2 })));
  });

  it('event: the two links take none of the 8 slots, and their pairs stay unchecked at no cost', async () => {
    const h = harness();
    const { a, b } = twoLinks(h);
    const row = h.rows[0]!;
    h.candidate(a, row, 'live');
    h.candidate(b, row, 'live');
    const singles = Array.from({ length: 8 }, (_, i) => {
      const l = h.link(10 + i);
      h.candidate(l, h.row(l.channelId, vid(10 + i)), 'live');
      h.pages(l, { '': page([]) });
      return l;
    });
    expect(await eventRun(h)).toMatchObject({ units: 8, multiLinkSkipped: 2, set: 0 });
    expect(h.fetched()).toEqual(singles.map(l => `${l.platformChannelId}:`));
    h.now += AVAILABILITY_EVENT_INTERVAL_MS;
    expect(await h.lane.runEventIfDue(signal())).toMatchObject({ units: 0, multiLinkSkipped: 2 });
    expect(flagged(h)).toEqual([]);
  });

  it('event at the 300-row limit: a channel seen only on the last row (its links may be cut) is skipped', async () => {
    const h = harness();
    const e = h.link(5);
    for (let n = 0; n < 299; n++) h.candidate(e, h.row(e.channelId, vid(1000 + n)), 'live');
    h.pages(e, { '': page([]) });
    const { a } = twoLinks(h);
    h.candidate(a, h.rows.find(r => r.videoId === twenty[0])!, 'ended');
    expect(await eventRun(h)).toMatchObject({ units: 1, multiLinkSkipped: 1, set: 0 });
    expect(h.fetched()).toEqual([`${e.platformChannelId}:`]);
    expect(skipped(h)[0]).toMatchObject({ linkId: a.linkId, links: null });
  });

  it('backfill: no fetch, no cursor entry and no progress write, so a later backfill still covers the link', async () => {
    const h = harness();
    twoLinks(h);
    const cursor: MembersBackfillCursor = { version: 2, links: {} };
    const onProgress = vi.fn(async () => {});
    expect(await h.lane.run('backfill-members', { signal: signal(), cursor, onProgress })).toMatchObject({ multiLinkSkipped: 2, units: 0, set: 0 });
    expect(h.youtube.fetchMembersPage).not.toHaveBeenCalled();
    expect(cursor.links).toEqual({});
    expect(onProgress).not.toHaveBeenCalled();
  });

  it('an event run named by channel slug uses the link list’s count', async () => {
    const h = harness();
    const { a, b } = twoLinks(h);
    h.candidate(a, h.rows[0]!, 'live');
    h.candidate(b, h.rows[0]!, 'live');
    expect(await h.lane.run('event', { signal: signal(), channelSlugs: ['talent-1'] })).toMatchObject({ units: 0, multiLinkSkipped: 2 });
    expect(h.youtube.fetchMembersPage).not.toHaveBeenCalled();
  });
});

// Review round 1, finding 4: a page that contradicts its own totalResults is anomalous UUMO data; it sets nothing.
describe('contradictory totals', () => {
  function setup(group = TODAY_GROUP) {
    const h = harness();
    const link = h.link(1, linkIn(group, 1));
    h.row(link.channelId, vid(1));
    h.row(link.channelId, vid(2));
    h.span(4);
    return { h, link };
  }

  it('an event page listing more items than its totalResults sets nothing', async () => {
    const { h, link } = setup();
    h.candidate(link, h.rows[0]!, 'live');
    h.pages(link, { '': page([vid(1), vid(2)], { total: 0 }) });
    expect(await eventRun(h)).toMatchObject({ set: 0, breakers: 1 });
    expect(h.store.setMembers).not.toHaveBeenCalled();
    expect(flagged(h)).toEqual([]);
    expect(h.logged('availability: members breaker')[0]?.[1]).toMatchObject({ linkId: link.linkId, reason: 'total', items: 2, totalResults: 0 });
  });

  it('the same page as daily page 1 sets nothing and leaves the walk unjudged', async () => {
    const { h, link } = setup();
    h.row(link.channelId, vid(9), { flagged: true });
    h.pages(link, { '': page([vid(1), vid(2)], { total: 0 }) });
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ set: 0, breakers: 1, cleared: 0, walksUnjudged: 1 });
    expect(h.logged('availability: walk unjudged')[0]?.[1]).toMatchObject({ why: 'tripped' });
    expect(h.store.setMembers).not.toHaveBeenCalled();
    expect(h.store.clearMembers).not.toHaveBeenCalled();
  });

  it('the same page in a backfill sets nothing and marks the link done, unjudged', async () => {
    const { h, link } = setup();
    h.pages(link, { '': page([vid(1), vid(2)], { total: 0 }) });
    const cursor: MembersBackfillCursor = { version: 2, links: {} };
    const onProgress = vi.fn(async () => {});
    expect(await h.lane.run('backfill-members', { signal: signal(), cursor, onProgress })).toMatchObject({ set: 0, breakers: 1, walksUnjudged: 1 });
    expect(cursor.links[link.linkId]).toMatchObject({ done: true, newFlags: 0 });
    expect(onProgress).toHaveBeenCalled();
    expect(h.store.setMembers).not.toHaveBeenCalled();
  });

  it('a walk whose items pass page 1’s totalResults trips on the page that passes it', async () => {
    const { h, link } = setup();
    h.pages(link, { '': page([vid(1)], { total: 1, next: 'p2' }), p2: page([vid(2)]) });
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ breakers: 1, walksUnjudged: 1 });
    // Page 1's set waited for the walk (finding 1), so the trip on page 2 leaves nothing flagged.
    expect(flagged(h)).toEqual([]);
  });

  // Review round 2, finding 2: judge() returned before recording an empty page's totalResults, so a later page set
  // its own total as the walk's and the guard never fired.
  it.each(['daily', 'backfill-members'] as const)('%s: an empty page 1 declaring totalResults 0 lets no later page set', async (mode) => {
    const { h, link } = setup();
    h.span(1_000);
    h.pages(link, { '': page([], { total: 0, next: 'p2' }), p2: page([vid(1)], { total: 1 }) });
    expect(await h.lane.run(mode, { signal: signal() })).toMatchObject({ set: 0, breakers: 1, walksUnjudged: 1 });
    expect(h.logged('availability: members breaker')[0]?.[1]).toMatchObject({ linkId: link.linkId, reason: 'total', walkItems: 1, totalResults: 0 });
    expect(h.store.setMembers).not.toHaveBeenCalled();
    expect(flagged(h)).toEqual([]);
    // A total trip is the run's verdict only: nothing is marked.
    expect(h.markers()).toEqual({});
  });

  it.each([[2], [5], [null]])('a totalResults of %s (equal, above the items or absent) still sets', async (total) => {
    const { h, link } = setup(OTHER_GROUP);
    h.pages(link, { '': page([vid(1), vid(2)], { total }) });
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ set: 2, breakers: 0 });
    expect(flagged(h)).toEqual([vid(1), vid(2)]);
  });
});

// Internal review of the round-1 fixes (P2): fewer items than totalResults (a privated or removed members archive
// still counted) contradicts nothing. As at bf6f3150 it only stops the clears; the walk's sets stand, and a
// backfill link is not marked done with nothing set.
describe('a count below totalResults guards only the clears', () => {
  function hundred(h: Harness, link: Link) {
    const ids = Array.from({ length: 100 }, (_, i) => vid(6000 + i));
    for (const id of ids) h.row(link.channelId, id);
    h.span(100_000);
    h.pages(link, { '': page(ids.slice(0, 50), { next: 'p2', total: 101 }), p2: page(ids.slice(50)) });
    return ids;
  }

  it('a backfill with 100 listed items and totalResults 101 sets all 100 and finishes the link', async () => {
    const h = harness();
    const link = h.link(1);
    hundred(h, link);
    const cursor: MembersBackfillCursor = { version: 2, links: {} };
    expect(await h.lane.run('backfill-members', { signal: signal(), cursor })).toMatchObject({ set: 100, breakers: 0, walksUnjudged: 0 });
    expect(cursor.links[link.linkId]).toEqual({ done: true, newFlags: 100 });
    expect(flagged(h)).toHaveLength(100);
  });

  it('the daily slice walk sets all 100 but clears nothing (unjudged as total_mismatch)', async () => {
    const h = harness();
    const link = h.link(1, linkIn(TODAY_GROUP, 1));
    hundred(h, link);
    const old = h.row(link.channelId, vid(999), { flagged: true });
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ set: 100, cleared: 0, walksComplete: 0, walksUnjudged: 1 });
    expect(h.logged('availability: walk unjudged')[0]?.[1]).toMatchObject({ why: 'total_mismatch', pages: 2, items: 100 });
    expect(h.store.clearMembers).not.toHaveBeenCalled();
    expect(old.flagged).toBe(true);
  });
});

describe('no members playlist', () => {
  it.each([['playlistNotFound'], ['notFound'], ['playlistItemsNotAccessible']])(
    '%s: no sets, no clears and a 24 h cache, logged once per cache period', async (reason) => {
      const h = harness();
      const link = h.link(1, linkIn(TODAY_GROUP, 1));
      h.row(link.channelId, vid(1), { flagged: true });
      h.pages(link, { '': absent(reason) });
      expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ noMembers: 1, set: 0, cleared: 0, walksComplete: 0 });
      expect(h.store.matchPage).not.toHaveBeenCalled();
      expect(h.store.clearMembers).not.toHaveBeenCalled();
      h.now = T0 + DAY - 1;
      expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ cachedSkipped: 1, units: 0 });
      h.now = T0 + DAY;
      expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ noMembers: 1, units: 1 });
      expect(h.logged('availability: no members playlist')).toHaveLength(2);
      expect(flagged(h)).toEqual([vid(1)]);
    });

  it('an empty page writes nothing', async () => {
    const h = harness();
    const link = h.link(1, linkIn(TODAY_GROUP, 1));
    h.row(link.channelId, vid(1), { flagged: true });
    h.pages(link, { '': page([], { total: 0 }) });
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ set: 0, cleared: 0, walksComplete: 0, walksUnjudged: 1 });
    expect(h.store.matchPage).not.toHaveBeenCalled();
    expect(h.store.selectFlagged).not.toHaveBeenCalled();
    expect(h.store.clearMembers).not.toHaveBeenCalled();
  });
});

describe('clears (daily walk)', () => {
  function walker() {
    const h = harness();
    const link = h.link(1, linkIn(TODAY_GROUP, 1));
    return { h, link };
  }

  it('a complete walk clears an old flagged row that is absent, keeps young and present rows, and reuses page 1', async () => {
    const { h, link } = walker();
    h.row(link.channelId, vid(1), { flagged: true });
    h.row(link.channelId, vid(3), { flagged: true });
    const gone = h.row(link.channelId, vid(4), { flagged: true });
    h.row(link.channelId, vid(5), { flagged: true, createdAt: T0 - DAY + MIN });
    h.pages(link, { '': page([vid(1), vid(2)], { next: 'p2', total: 3 }), p2: page([vid(3)]) });
    const result = await h.lane.run('daily', { signal: signal() });
    expect(result).toMatchObject({ walksComplete: 1, walksUnjudged: 0, cleared: 1, clearsCapped: 0, pages: 2, units: 2 });
    expect(h.fetched()).toEqual([`${link.platformChannelId}:`, `${link.platformChannelId}:p2`]);
    expect(h.store.clearMembers).toHaveBeenCalledWith(link.channelId, [gone.rowId], stamp(T0 - DAY), expect.anything());
    expect(flagged(h)).toEqual([vid(1), vid(3), vid(5)]);
    expect(h.logged('availability: members cleared')).toHaveLength(1);
    expect(h.lane.takeChanged()).toBe(1);
  });

  it('clears at most 3 per channel, oldest first, and counts the rest as capped', async () => {
    const { h, link } = walker();
    const old = [6, 5, 4, 3, 2].map(d => h.row(link.channelId, vid(10 + d), { flagged: true, createdAt: T0 - d * DAY }));
    h.pages(link, { '': page([vid(1)], { total: 1 }) });
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ cleared: 3, clearsCapped: 2 });
    expect(h.store.clearMembers).toHaveBeenCalledWith(link.channelId, old.slice(0, 3).map(r => r.rowId), expect.any(String), expect.anything());
    expect(h.logged('availability: members clears capped')).toHaveLength(1);
  });

  const unjudged: Array<[string, (h: Harness, link: Link) => void]> = [
    ['an empty walk', (h, link) => h.pages(link, { '': page([]) })],
    ['a walk truncated at 20 pages', (h, link) => h.pages(link, Object.fromEntries(Array.from({ length: 25 }, (_, i) =>
      [i === 0 ? '' : `p${i}`, page([vid(1000 + i)], { next: `p${i + 1}` })])))],
    ['a totalResults mismatch', (h, link) => h.pages(link, { '': page([vid(1)], { total: 2 }) })],
    // P1 never confirmed totalResults for an API key: without it a short last page could clear.
    ['a walk without totalResults', (h, link) => h.pages(link, { '': page([vid(1)], { next: 'p2' }), p2: page([vid(2)]) })],
    ['a next-page token the adapter cannot send', (h, link) => h.pages(link, { '': page([vid(1)], { next: 'bad token!', total: 2 }) })],
    ['a page token YouTube refuses', (h, link) => h.pages(link, { '': page([vid(1)], { next: 'p2', total: 2 }), p2: coded('bad_request') })],
    ['noMembers on page 2', (h, link) => h.pages(link, { '': page([vid(1)], { next: 'p2' }), p2: absent() })],
    ['a breaker on page 3', (h, link) => {
      const ids = Array.from({ length: 6 }, (_, i) => vid(500 + i));
      for (const id of ids) h.row(link.channelId, id);
      h.span(6);
      h.pages(link, { '': page([vid(1)], { next: 'p2' }), p2: page([vid(2)], { next: 'p3' }), p3: page(ids, { next: 'p4' }), p4: page([vid(3)]) });
    }],
    ['a repeated page token', (h, link) => h.pages(link, { '': page([vid(1)], { next: 'p2' }), p2: page([vid(2)], { next: 'p2' }) })],
    ['a duplicate id across pages', (h, link) => h.pages(link, { '': page([vid(1)], { next: 'p2' }), p2: page([vid(1)]) })],
    ['an error on page 2', (h, link) => h.pages(link, { '': page([vid(1)], { next: 'p2' }), p2: coded('rate_limited') })],
    ['truncated flagged rows', (h, link) => {
      for (let i = 0; i < 501; i++) h.row(link.channelId, vid(2000 + i), { flagged: true });
      h.pages(link, { '': page([vid(1)], { total: 1 }) });
    }],
  ];
  it.each(unjudged)('%s clears nothing', async (_label, setup) => {
    const { h, link } = walker();
    const old = h.row(link.channelId, vid(999), { flagged: true });
    setup(h, link);
    const result = await h.lane.run('daily', { signal: signal() });
    expect(result).toMatchObject({ cleared: 0, walksComplete: 0, walksUnjudged: 1 });
    expect(h.store.clearMembers).not.toHaveBeenCalled();
    expect(old.flagged).toBe(true);
    expect(h.youtube.fetchMembersPage.mock.calls.length).toBeLessThanOrEqual(20);
  });

  it('a token problem leaves the walk unjudged without backing the link off or fetching an unsendable token', async () => {
    const { h, link } = walker();
    h.pages(link, { '': page([vid(1)], { next: 'bad token!', total: 2 }) });
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ walksUnjudged: 1, backedOff: 0, units: 1 });
    expect(h.fetched()).toEqual([`${link.platformChannelId}:`]);
    expect(h.logged('availability: walk unjudged')[0]?.[1]).toMatchObject({ why: 'unsendable_token' });
    h.pages(link, { '': page([vid(1)], { next: 'p2', total: 2 }), p2: coded('bad_request') });
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ walksUnjudged: 1, backedOff: 0, units: 2 });
    expect(h.logged('availability: walk unjudged')[1]?.[1]).toMatchObject({ why: 'bad_token' });
    // Not backed off: the next run reads page 1 again.
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ backedOff: 0, units: 2 });
  });

  it('a row present on any page is never cleared (set wins)', async () => {
    const { h, link } = walker();
    h.row(link.channelId, vid(7), { flagged: true });
    h.pages(link, { '': page([vid(1)], { next: 'p2', total: 3 }), p2: page([vid(2)], { next: 'p3' }), p3: page([vid(7)]) });
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ walksComplete: 1, cleared: 0 });
    expect(h.store.clearMembers).not.toHaveBeenCalled();
  });

  it('a channel with more than one YouTube link is never walked or cleared', async () => {
    const { h, link } = walker();
    h.link(2, linkIn(OTHER_GROUP, 2), link.channelId);
    h.row(link.channelId, vid(8), { flagged: true });
    h.pages(link, { '': page([vid(1)], { total: 1 }) });
    expect(await h.lane.run('daily', { signal: signal() }))
      .toMatchObject({ units: 0, multiLinkSkipped: 2, cleared: 0, walksComplete: 0, walksUnjudged: 0 });
    expect(h.youtube.fetchMembersPage).not.toHaveBeenCalled();
    expect(h.store.clearMembers).not.toHaveBeenCalled();
  });

  it('backfill sets from every page and never clears', async () => {
    const { h, link } = walker();
    h.row(link.channelId, vid(2));
    const stale = h.row(link.channelId, vid(8), { flagged: true });
    h.pages(link, { '': page([vid(1)], { next: 'p2', total: 2 }), p2: page([vid(2)]) });
    expect(await h.lane.run('backfill-members', { signal: signal() })).toMatchObject({ set: 1, cleared: 0, walksComplete: 0 });
    expect(h.store.selectFlagged).not.toHaveBeenCalled();
    expect(h.store.clearMembers).not.toHaveBeenCalled();
    expect(stale.flagged).toBe(true);
  });
});

describe('walk slice and caps', () => {
  it('daily walks only the links of today’s group; page 1 of every link is still read', async () => {
    const h = harness();
    const today = h.link(1, linkIn(TODAY_GROUP, 1)), other = h.link(2, linkIn(OTHER_GROUP, 2));
    h.pages(today, { '': page([vid(1)], { next: 'p2', total: 2 }), p2: page([vid(2)]) });
    h.pages(other, { '': page([vid(3)], { next: 'p2' }), p2: page([vid(4)]) });
    const result = await h.lane.run('daily', { signal: signal() });
    expect(h.fetched()).toEqual([`${today.platformChannelId}:`, `${other.platformChannelId}:`, `${today.platformChannelId}:p2`]);
    expect(result).toMatchObject({ walksComplete: 1, units: 3 });
  });

  it('a walk of more than 200 fresh matches passes the channel cap, writes nothing and is done', async () => {
    const h = harness();
    const link = h.link(1);
    fifties(h, link, 5);
    const cursor: MembersBackfillCursor = { version: 2, links: {} };
    const result = await h.lane.run('backfill-members', { signal: signal(), cursor });
    expect(result).toMatchObject({ set: 0, walksUnjudged: 1, units: 5 });
    expect(h.logged('availability: members cap')).toHaveLength(1);
    expect(h.store.setMembers).not.toHaveBeenCalled();
    // A capped link is done: a resumed run does not pay for it again.
    expect(cursor.links[link.linkId]).toEqual({ done: true, newFlags: 0 });
    h.youtube.fetchMembersPage.mockClear();
    expect(await h.lane.run('backfill-members', { signal: signal(), cursor })).toMatchObject({ units: 0, set: 0 });
  });

  it('a walk of exactly 200 fresh matches sets them all, at most 50 video ids per call', async () => {
    const h = harness();
    const link = h.link(1);
    fifties(h, link, 4);
    const cursor: MembersBackfillCursor = { version: 2, links: {} };
    expect(await h.lane.run('backfill-members', { signal: signal(), cursor })).toMatchObject({ set: 200, walksUnjudged: 0 });
    expect(h.store.setMembers.mock.calls.map(([, , ids]) => ids.length)).toEqual([50, 50, 50, 50]);
    expect(cursor.links[link.linkId]).toEqual({ done: true, newFlags: 200 });
    expect(flagged(h)).toHaveLength(200);
  });

  it('the backfill cap is a per-channel total across resumed runs', async () => {
    const h = harness();
    const a = h.link(1), other = h.link(3);
    const ids = Array.from({ length: 20 }, (_, i) => vid(4000 + i));
    for (const id of ids) h.row(a.channelId, id);
    h.row(other.channelId, vid(4100));
    h.span(100_000);
    h.pages(a, { '': page(ids.slice(0, 15)) });
    h.pages(other, { '': page([vid(4100)]) });
    // An earlier run already flagged 190 rows of this channel.
    const cursor: MembersBackfillCursor = { version: 2, links: { [a.linkId]: { done: false, newFlags: 190 } } };
    const result = await h.lane.run('backfill-members', { signal: signal(), cursor });
    // 190 + 15 > 200: link a caps and writes nothing.
    expect(result).toMatchObject({ set: 1, units: 2 });
    expect(h.fetched()).toEqual([`${a.platformChannelId}:`, `${other.platformChannelId}:`]);
    expect(cursor.links[a.linkId]).toEqual({ done: true, newFlags: 190 });
    expect(flagged(h)).toEqual([vid(4100)]);
  });

  it('a page token refused or unsendable mid-walk marks the backfill link done, unjudged, with nothing written and no backoff', async () => {
    const h = harness();
    const link = h.link(1, linkIn(OTHER_GROUP, 1));
    h.row(link.channelId, vid(1));
    h.pages(link, { '': page([vid(1)], { next: 'p2' }), p2: coded('bad_request') });
    const cursor: MembersBackfillCursor = { version: 2, links: {} };
    expect(await h.lane.run('backfill-members', { signal: signal(), cursor })).toMatchObject({ walksUnjudged: 1, backedOff: 0, units: 2, set: 0 });
    expect(cursor.links[link.linkId]).toEqual({ done: true, newFlags: 0 });
    expect(h.logged('availability: walk unjudged')[0]?.[1]).toMatchObject({ why: 'bad_token' });
    expect(await h.lane.run('backfill-members', { signal: signal(), cursor })).toMatchObject({ units: 0 });
    // A next-page token that could never be sent is not fetched at all.
    h.pages(link, { '': page([vid(1)], { next: 'not sendable' }) });
    const unsendable: MembersBackfillCursor = { version: 2, links: {} };
    expect(await h.lane.run('backfill-members', { signal: signal(), cursor: unsendable })).toMatchObject({ walksUnjudged: 1, units: 1, set: 0 });
    expect(unsendable.links[link.linkId]).toEqual({ done: true, newFlags: 0 });
    expect(h.store.setMembers).not.toHaveBeenCalled();
    // The link was never backed off: a daily run reads its page 1 (outside the walk slice, page 1 alone sets).
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ backedOff: 0, units: 1, set: 1 });
  });

  it('stops at maxUnits before the next fetch', async () => {
    const h = harness();
    for (let n = 1; n <= 3; n++) h.pages(h.link(n), { '': page([]) });
    expect(await h.lane.run('daily', { signal: signal(), maxUnits: 2 })).toMatchObject({ units: 2, stoppedAtMaxUnits: true, ended: null });
    expect(h.youtube.fetchMembersPage).toHaveBeenCalledTimes(2);
  });

  it.each([[0], [301], [1.5]])('refuses maxUnits %s as invalid input', async (maxUnits) => {
    const h = harness();
    expect(await h.lane.run('daily', { signal: signal(), maxUnits })).toMatchObject({ ended: { reason: 'invalid_input' }, units: 0 });
  });

  it('limits a run to the named channel slugs and refuses an unknown slug before any provider call', async () => {
    const h = harness();
    const a = h.link(1), b = h.link(2);
    h.pages(a, { '': page([]) });
    h.pages(b, { '': page([]) });
    await h.lane.run('daily', { signal: signal(), channelSlugs: ['talent-2'] });
    expect(h.fetched()).toEqual([`${b.platformChannelId}:`]);
    expect(await h.lane.run('daily', { signal: signal(), channelSlugs: ['talent-2', 'nobody'] })).toMatchObject({ ended: { reason: 'invalid_input' } });
    expect(h.youtube.fetchMembersPage).toHaveBeenCalledTimes(1);
    // Event mode filters its candidates the same way.
    h.candidate(a, h.row(a.channelId, vid(1)), 'live');
    h.candidate(b, h.row(b.channelId, vid(2)), 'live');
    h.lane.armEventRuns(T0 - AVAILABILITY_BOOT_DELAY_MS);
    await h.lane.run('event', { signal: signal(), channelSlugs: ['talent-1'] });
    expect(h.fetched().at(-1)).toBe(`${a.platformChannelId}:`);
    expect(h.youtube.fetchMembersPage).toHaveBeenCalledTimes(2);
  });
});

describe('backfill cursor', () => {
  it('starts a link only when the unit budget covers a whole walk; done links are not fetched again', async () => {
    const h = harness();
    const a = h.link(1), b = h.link(2);
    h.pages(a, { '': page([vid(1)], { next: 'p2' }), p2: page([vid(2)], { next: 'p3' }), p3: page([vid(3)]) });
    h.pages(b, { '': page([vid(4)]) });
    const cursor: MembersBackfillCursor = { version: 2, links: {} };
    const onProgress = vi.fn(async (_c: MembersBackfillCursor) => {});
    // 21 units: link a needs at most 20, so it starts; 18 are left, so b does not.
    expect(await h.lane.run('backfill-members', { signal: signal(), maxUnits: 21, cursor, onProgress })).toMatchObject({ units: 3, stoppedAtMaxUnits: true });
    expect(cursor).toEqual({ version: 2, links: { [a.linkId]: { done: true, newFlags: 0 } } });
    expect(onProgress).toHaveBeenCalledTimes(1);
    await h.lane.run('backfill-members', { signal: signal(), cursor, onProgress });
    expect(h.fetched()).toEqual([`${a.platformChannelId}:`, `${a.platformChannelId}:p2`, `${a.platformChannelId}:p3`, `${b.platformChannelId}:`]);
    expect(cursor.links[b.linkId]).toEqual({ done: true, newFlags: 0 });
    // A finished cursor fetches nothing.
    await h.lane.run('backfill-members', { signal: signal(), cursor, onProgress });
    expect(h.youtube.fetchMembersPage).toHaveBeenCalledTimes(4);
  });

  it.each([[1], [19]])('refuses a backfill with maxUnits %i, below one whole walk, before any provider call', async (maxUnits) => {
    const h = harness();
    h.pages(h.link(1), { '': page([]) });
    expect(await h.lane.run('backfill-members', { signal: signal(), maxUnits })).toMatchObject({ ended: { reason: 'invalid_input' }, units: 0 });
    expect(h.youtube.fetchMembersPage).not.toHaveBeenCalled();
    expect(await h.lane.run('backfill-members', { signal: signal(), maxUnits: 20 })).toMatchObject({ ended: null, units: 1 });
  });

  /** Backfill invocations as the CLI runs them: a fresh lane each, the cursor read back from what onProgress saved. */
  async function invocations(h: Harness, maxUnits: number, until: () => boolean = () => false) {
    let disk = JSON.stringify({ version: 2, links: {} });
    let breakers = 0, runs = 0;
    const done = () => h.links.every(l => (JSON.parse(disk) as MembersBackfillCursor).links[l.linkId]?.done === true);
    while (!done() && !until() && runs < 40) {
      runs += 1;
      const cursor = JSON.parse(disk) as MembersBackfillCursor;
      const result = await h.make().run('backfill-members', { signal: signal(), maxUnits, cursor,
        onProgress: async c => { disk = JSON.stringify(c); } });
      breakers += result.breakers;
    }
    return { cursor: JSON.parse(disk) as MembersBackfillCursor, breakers, runs };
  }

  // Review round 1, finding 2: the breaker's totals live only in one invocation, so a link is judged whole in one
  // invocation or not at all. Where the unit budget splits the runs must not change the verdict.
  it.each([[0], [18], [19], [20], [21]])('with %i one-page links ahead, the rising feed trips and writes nothing', async (fillers) => {
    const h = harness();
    for (let n = 1; n <= fillers; n++) h.pages(h.link(100 + n), { '': page([]) });
    const target = h.link(1);
    threePageFeed(h, target, RISING);
    const { cursor, breakers } = await invocations(h, 21);
    expect(h.store.setMembers).not.toHaveBeenCalled();
    expect(flagged(h)).toEqual([]);
    expect(breakers).toBe(1);
    expect(cursor.links[target.linkId]).toEqual({ done: true, newFlags: 0 });
  });

  it.each([[0], [18], [19], [20], [21]])('with %i one-page links ahead, a passing feed is set whole', async (fillers) => {
    const h = harness();
    for (let n = 1; n <= fillers; n++) h.pages(h.link(100 + n), { '': page([]) });
    const target = h.link(1);
    const ids = threePageFeed(h, target, PASSING);
    const { cursor, breakers } = await invocations(h, 21);
    expect(flagged(h)).toEqual([...ids].sort());
    expect(breakers).toBe(0);
    expect(cursor.links[target.linkId]).toEqual({ done: true, newFlags: 15 });
  });

  it('a rate limit on page 2 leaves the link unfinished; the next run walks it from page 1 and judges it whole', async () => {
    const h = harness();
    const link = h.link(1);
    threePageFeed(h, link, RISING);
    const p2 = page(h.rows.slice(5, 10).map(r => r.videoId), { next: 'p3', oldest: FEED_OLDEST[1] });
    let calls = 0;
    h.pages(link, { '': page(h.rows.slice(0, 5).map(r => r.videoId), { next: 'p2', oldest: FEED_OLDEST[0] }),
      p2: async () => { calls += 1; if (calls === 1) throw coded('rate_limited'); return p2; } });
    const cursor: MembersBackfillCursor = { version: 2, links: {} };
    expect(await h.lane.run('backfill-members', { signal: signal(), cursor })).toMatchObject({ set: 0, backedOff: 1 });
    expect(cursor.links[link.linkId]).toEqual({ done: false, newFlags: 0 });
    expect(await h.lane.run('backfill-members', { signal: signal(), cursor })).toMatchObject({ set: 0, breakers: 1 });
    expect(h.fetched().map(f => f.split(':')[1])).toEqual(['', 'p2', '', 'p2']);
    expect(cursor.links[link.linkId]).toEqual({ done: true, newFlags: 0 });
    expect(flagged(h)).toEqual([]);
  });

  // Review round 1, finding 9: the cap's count is saved before each set is sent, and stays if the set fails.
  describe('the saved cap count', () => {
    function recorder(h: Harness, link: Link) {
      let saved: MembersBackfillCursor | null = null;
      const seen: unknown[] = [];
      const setMembers = h.store.setMembers.getMockImplementation()!;
      h.store.setMembers.mockImplementation(async (...args) => { seen.push(saved?.links[link.linkId] ?? null); return setMembers(...args); });
      const onProgress = vi.fn(async (c: MembersBackfillCursor) => { saved = JSON.parse(JSON.stringify(c)) as MembersBackfillCursor; });
      return { seen, onProgress, saved: () => saved };
    }

    // Internal review of the round-1 fixes (P3): the reservation is the call's video ids, saved as `pending`, so a
    // resumed run can tell what the failed call left unflagged instead of counting it twice.
    it('records each set call’s video ids as pending in the saved cursor before it is sent', async () => {
      const h = harness();
      const link = h.link(1);
      const ids = Array.from({ length: 60 }, (_, i) => vid(5000 + i));
      for (const id of ids) h.row(link.channelId, id);
      h.pages(link, { '': page(ids.slice(0, 50), { next: 'p2' }), p2: page(ids.slice(50)) });
      const r = recorder(h, link);
      const cursor: MembersBackfillCursor = { version: 2, links: {} };
      expect(await h.lane.run('backfill-members', { signal: signal(), cursor, onProgress: r.onProgress })).toMatchObject({ set: 60 });
      expect(r.seen).toEqual([{ done: false, newFlags: 0, pending: ids.slice(0, 50) }, { done: false, newFlags: 50, pending: ids.slice(50) }]);
      expect(r.saved()?.links[link.linkId]).toEqual({ done: true, newFlags: 60 });
    });

    it('a failed save of that count sends no set', async () => {
      const h = harness();
      const link = h.link(1);
      for (const n of [1, 2, 3]) h.row(link.channelId, vid(n));
      h.pages(link, { '': page([vid(1), vid(2), vid(3)]) });
      const onProgress = vi.fn(async () => { throw new Error('ENOSPC'); });
      expect(await h.lane.run('backfill-members', { signal: signal(), cursor: { version: 2, links: {} }, onProgress }))
        .toMatchObject({ set: 0, ended: { reason: 'database' } });
      expect(h.store.setMembers).not.toHaveBeenCalled();
      expect(flagged(h)).toEqual([]);
    });

    it('a set whose acknowledgement is lost stays counted, so a resumed backfill cannot pass 200', async () => {
      const h = harness();
      const link = h.link(1);
      fifties(h, link, 4);
      const r = recorder(h, link);
      const setMembers = h.store.setMembers.getMockImplementation()!;
      let calls = 0;
      h.store.setMembers.mockImplementation(async (...args) => {
        const out = await setMembers(...args);
        calls += 1;
        if (calls === 4) throw new Error('D1DeadlineError: the commit outlived its deadline');
        return out;
      });
      const first = await h.lane.run('backfill-members', { signal: signal(), cursor: { version: 2, links: {} }, onProgress: r.onProgress });
      expect(first.ended).toMatchObject({ reason: 'database' });
      expect(flagged(h)).toHaveLength(200);
      expect(reserved(r.saved()!.links[link.linkId]!)).toBeGreaterThanOrEqual(200);
      // The playlist grows by 50 before the resumed run: the channel's total must stay at 200.
      fifties(h, link, 5);
      await h.lane.run('backfill-members', { signal: signal(), cursor: r.saved()!, onProgress: r.onProgress });
      expect(flagged(h)).toHaveLength(200);
      expect(r.saved()!.links[link.linkId]).toEqual({ done: true, newFlags: 200 });
    });

    it('a set that failed before committing is not counted twice on resume: the walk sends it again and stops at 200', async () => {
      const h = harness();
      const link = h.link(1);
      const ids = fifties(h, link, 4);
      const r = recorder(h, link);
      const setMembers = h.store.setMembers.getMockImplementation()!;
      let calls = 0;
      h.store.setMembers.mockImplementation(async (...args) => {
        calls += 1;
        if (calls === 2) throw new Error('D1 remote operation failed');
        return setMembers(...args);
      });
      await h.lane.run('backfill-members', { signal: signal(), cursor: { version: 2, links: {} }, onProgress: r.onProgress });
      expect(flagged(h)).toHaveLength(50);
      expect(r.saved()!.links[link.linkId]).toEqual({ done: false, newFlags: 50, pending: ids.slice(50, 100) });
      h.store.setMembers.mockImplementation(setMembers);
      await h.lane.run('backfill-members', { signal: signal(), cursor: r.saved()!, onProgress: r.onProgress });
      // 50 set + 50 pending (still unflagged, so not counted again) + 100 fresh = 200: the walk fits and is set whole.
      expect(flagged(h)).toHaveLength(200);
      expect(r.saved()!.links[link.linkId]).toEqual({ done: true, newFlags: 200 });
      expect(h.logged('availability: members cap')).toHaveLength(0);
    });

    it('two transient set failures, then a success: a 150-match channel is set whole and never reserves more than 200', async () => {
      const h = harness();
      const link = h.link(1);
      fifties(h, link, 3);
      const setMembers = h.store.setMembers.getMockImplementation()!;
      let calls = 0;
      h.store.setMembers.mockImplementation(async (...args) => {
        calls += 1;
        if (calls <= 2) throw new Error('D1 remote operation failed');
        return setMembers(...args);
      });
      let disk: MembersBackfillCursor = { version: 2, links: {} };
      const reservations: number[] = [];
      const onProgress = async (c: MembersBackfillCursor) => {
        disk = JSON.parse(JSON.stringify(c)) as MembersBackfillCursor;
        const entry = disk.links[link.linkId];
        if (entry) reservations.push(reserved(entry));
      };
      const ends: Array<string | null> = [];
      // Three CLI invocations: a fresh lane each, the cursor read back from what the last one saved.
      for (let run = 0; run < 3; run++) {
        const result = await h.make().run('backfill-members', { signal: signal(), cursor: JSON.parse(JSON.stringify(disk)) as MembersBackfillCursor, onProgress });
        ends.push(result.ended?.reason ?? null);
      }
      expect(ends).toEqual(['database', 'database', null]);
      expect(flagged(h)).toHaveLength(150);
      expect(disk.links[link.linkId]).toEqual({ done: true, newFlags: 150 });
      expect(Math.max(...reservations)).toBeLessThanOrEqual(200);
      expect(h.logged('availability: members cap')).toHaveLength(0);
    });
  });

  it('a dry run reports what would change, calls no write method and reports no progress', async () => {
    const h = harness();
    const link = h.link(1, linkIn(TODAY_GROUP, 1));
    h.row(link.channelId, vid(1));
    h.row(link.channelId, vid(9), { flagged: true });
    h.pages(link, { '': page([vid(1)], { total: 1 }) });
    const daily = await h.lane.run('daily', { signal: signal(), dryRun: true });
    expect(daily).toMatchObject({ dryRun: true, set: 1, cleared: 1 });
    const cursor: MembersBackfillCursor = { version: 2, links: {} };
    const onProgress = vi.fn(async () => {});
    expect(await h.lane.run('backfill-members', { signal: signal(), dryRun: true, cursor, onProgress })).toMatchObject({ set: 1 });
    expect(h.store.setMembers).not.toHaveBeenCalled();
    expect(h.store.clearMembers).not.toHaveBeenCalled();
    expect(onProgress).not.toHaveBeenCalled();
    expect(h.lane.takeChanged()).toBe(0);
    expect(flagged(h)).toEqual([vid(9)]);
    const sets = h.logged('availability: members set');
    expect(sets).toHaveLength(2);
    expect(sets.every(c => (c[1] as { dryRun?: boolean }).dryRun === true)).toBe(true);
  });
});

// Internal review of the round-1 fixes (P2; round-1 finding 1 was only partly closed): a walk that trips is
// remembered in one public__worker_job_run state row (no DDL), so the page-1-only paths (event runs, and daily page 1
// outside the walk slice) cannot set what the walk rejected. A passing walk that matched rows and passed a ratio
// check on its final totals clears the marker; it expires 14 days after the trip. Since the internal review of fix
// pass 2, only a walk's ratio or no_published_at trip on page 2 or later (or on its final totals) marks the link.
describe('trip markers', () => {
  /** The review's rising feed (5/9, then 10/14) on a link walked today, with a page-1 row due for the event lane. */
  function rising(h: Harness) {
    const link = h.link(1, linkIn(TODAY_GROUP, 1));
    const ids = threePageFeed(h, link, RISING, { total: 15 });
    h.candidate(link, h.rows.find(r => r.videoId === ids[0])!, 'ended');
    return { link, ids };
  }
  function spans(h: Harness, values: readonly [number, number, number]) {
    const bySince = new Map(FEED_OLDEST.map((at, i) => [stamp(Date.parse(at)), values[i]!]));
    h.store.spanCount.mockImplementation(async (_channelId: string, since: string) => bySince.get(since) ?? 0);
  }

  it('after the slice-day walk trips, the next event run and the next daily run outside the slice set nothing', async () => {
    const h = harness();
    const { link } = rising(h);
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ set: 0, breakers: 1 });
    expect(h.markers()).toEqual({ [link.linkId]: { at: T0, until: T0 + 14 * DAY, reason: 'ratio' } });
    // The event lane reads page 1, which alone passes (5/9): its sets are held.
    expect(await eventRun(h)).toMatchObject({ units: 1, set: 0, breakers: 0, tripLatched: 1 });
    // Tomorrow the link is outside the walk slice: page 1 is read and held again.
    h.now = T0 + DAY;
    expect(walkGroup(link.linkId)).not.toBe(pacificDayNumber(h.now) % 7);
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ units: 1, set: 0, tripLatched: 1 });
    expect(h.store.setMembers).not.toHaveBeenCalled();
    expect(flagged(h)).toEqual([]);
    expect(h.logged('availability: trip marker holds sets')[0]?.[1]).toMatchObject({ linkId: link.linkId, reason: 'ratio', until: T0 + 14 * DAY });
  });

  it('is durable: a new lane instance (a restart) reads it once per run and still holds the sets', async () => {
    const h = harness();
    rising(h);
    await h.lane.run('daily', { signal: signal() });
    expect(h.store.markTrip).toHaveBeenCalledTimes(1);
    h.store.readTrips.mockClear();
    expect(await eventRun(h, h.make())).toMatchObject({ set: 0, tripLatched: 1 });
    expect(h.store.readTrips).toHaveBeenCalledTimes(1);
    h.now = T0 + DAY;
    expect(await h.make().run('daily', { signal: signal() })).toMatchObject({ set: 0, tripLatched: 1 });
    expect(h.store.readTrips).toHaveBeenCalledTimes(2);
    expect(flagged(h)).toEqual([]);
    // Holding changes nothing, so nothing more is written.
    expect(h.store.markTrip).toHaveBeenCalledTimes(1);
    expect(h.store.clearTrip).not.toHaveBeenCalled();
  });

  it('a complete passing walk clears it and sets the walk; page-1 runs set again afterwards', async () => {
    const h = harness();
    const { link, ids } = rising(h);
    await h.lane.run('daily', { signal: signal() });
    // A week later the link is walked again, and the feed now passes throughout.
    spans(h, PASSING);
    h.now = T0 + 7 * DAY;
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ set: 15, breakers: 0, tripLatched: 0 });
    expect(h.markers()).toEqual({});
    expect(flagged(h)).toEqual([...ids].sort());
    // Review round 2, finding 3: the set statement refuses a marked link, so the marker goes first.
    expect(h.store.clearTrip).toHaveBeenCalledWith(link.linkId, T0, expect.anything());
    expect(h.store.clearTrip.mock.invocationCallOrder[0]!).toBeLessThan(h.store.setMembers.mock.invocationCallOrder[0]!);
    // A new members stream on page 1 is set by the next event run.
    const fresh = h.row(link.channelId, vid(900));
    h.clearCandidates();
    h.candidate(link, fresh, 'live');
    h.pages(link, { '': page([vid(900), ...ids.slice(0, 4)], { oldest: FEED_OLDEST[0] }) });
    expect(await eventRun(h)).toMatchObject({ set: 1, tripLatched: 0 });
  });

  it('a passing backfill walk clears it too', async () => {
    const h = harness();
    const { link } = rising(h);
    await h.lane.run('daily', { signal: signal() });
    spans(h, PASSING);
    expect(await h.lane.run('backfill-members', { signal: signal() })).toMatchObject({ set: 15 });
    expect(h.markers()).toEqual({});
    expect(h.logged('availability: trip marker cleared')[0]?.[1]).toMatchObject({ mode: 'backfill-members', linkId: link.linkId });
  });

  it('expires 14 days after the trip', async () => {
    const h = harness();
    rising(h);
    await h.lane.run('daily', { signal: signal() });
    h.now = T0 + 14 * DAY - MIN;
    expect(await eventRun(h, h.make())).toMatchObject({ set: 0, tripLatched: 1 });
    h.now = T0 + 14 * DAY;
    expect(await eventRun(h, h.make())).toMatchObject({ set: 5, tripLatched: 0 });
  });

  // Review round 2: every page-1 run judges page 1 again, so a page-1 verdict needs no marker; one would only hold
  // the link's page-1 sets until its weekly walk after a one-off answer.
  it('a page-1 trip is that run’s verdict only: no marker, and the next page-1 look that passes sets', async () => {
    const h = harness();
    const link = h.link(1, linkIn(OTHER_GROUP, 1));
    const ids = Array.from({ length: 10 }, (_, i) => vid(200 + i));
    for (const id of ids) h.row(link.channelId, id);
    h.candidate(link, h.rows[0]!, 'live');
    h.pages(link, { '': page(ids, { total: 10 }) });
    h.span(12);
    expect(await eventRun(h)).toMatchObject({ set: 0, breakers: 1 });
    expect(h.store.markTrip).not.toHaveBeenCalled();
    expect(h.markers()).toEqual({});
    // The same page now passes, and the daily page-1 run outside the slice sets it.
    h.span(1_000);
    expect(walkGroup(link.linkId)).not.toBe(TODAY_GROUP);
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ units: 1, set: 10, breakers: 0, tripLatched: 0 });
  });

  it('a one-off page-1 count that lags a new item (total) holds nothing: the next day’s page-1 run sets the row', async () => {
    const h = harness();
    const group = (TODAY_GROUP + 3) % 7;
    const link = h.link(1, linkIn(group, 1));
    const old = Array.from({ length: 11 }, (_, i) => vid(400 + i));
    for (const id of old) h.row(link.channelId, id, { flagged: true });
    const fresh = h.row(link.channelId, vid(450));
    h.candidate(link, fresh, 'scheduled');
    // The new members stream is listed, but totalResults still counts 11.
    h.pages(link, { '': page([vid(450), ...old], { total: 11 }) });
    expect(await eventRun(h)).toMatchObject({ units: 1, set: 0, breakers: 1 });
    expect(h.markers()).toEqual({});
    h.pages(link, { '': page([vid(450), ...old], { total: 12 }) });
    h.now = T0 + DAY;
    expect(walkGroup(link.linkId)).not.toBe(pacificDayNumber(h.now) % 7);
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ units: 1, set: 1, tripLatched: 0 });
    expect(flagged(h)).toContain(vid(450));
  });

  it('a walk’s total trip (its items pass page 1’s totalResults) drops the walk but marks nothing', async () => {
    const h = harness();
    const link = h.link(1, linkIn(TODAY_GROUP, 1));
    const ids = Array.from({ length: 10 }, (_, i) => vid(500 + i));
    for (const id of ids) h.row(link.channelId, id);
    h.pages(link, { '': page(ids.slice(0, 5), { next: 'p2', total: 5 }), p2: page(ids.slice(5)) });
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ set: 0, breakers: 1, walksUnjudged: 1 });
    expect(h.markers()).toEqual({});
    // Tomorrow the link is outside the slice: page 1 alone is judged and set.
    h.now = T0 + DAY;
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ units: 1, set: 5, tripLatched: 0 });
  });

  // Internal review of the round-2 fixes (P2): a trip within a day of the run's copy of the marker used to write
  // nothing, so when another process had cleared that marker meanwhile, the newest uploads-like verdict was lost.
  it('every walk-level trip saves its marker again, with a fresh stamp', async () => {
    const h = harness();
    const { link } = rising(h);
    for (let n = 0; n < 3; n++) {
      expect(await h.lane.run('backfill-members', { signal: signal() })).toMatchObject({ set: 0, breakers: 1 });
      expect(h.markers()[link.linkId]).toEqual({ at: h.now, until: h.now + 14 * DAY, reason: 'ratio' });
      h.now += 2 * HOUR;
    }
    expect(h.store.markTrip).toHaveBeenCalledTimes(3);
  });

  it('a trip is saved even when the run’s copy shows a fresh marker that another process has cleared', async () => {
    const h = harness();
    const { link } = rising(h);
    h.store.readTrips.mockImplementationOnce(async () => ({
      state: JSON.stringify({ v: 1, links: { [link.linkId]: { at: T0 - HOUR, until: T0 - HOUR + 14 * DAY, reason: 'ratio' } } }) }));
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ set: 0, breakers: 1 });
    expect(h.markers()).toEqual({ [link.linkId]: { at: T0, until: T0 + 14 * DAY, reason: 'ratio' } });
  });

  // Internal review of the round-2 fixes (P2): the clear compared the marker's stamp (another host's clock) with this
  // run's start, so a marker saved again during the run by a host whose clock runs behind was removed.
  it('a clear removes only the marker the run read: one saved again meanwhile stays, whatever its stamp', async () => {
    const h = harness();
    const { link, ids } = rising(h);
    await h.lane.run('daily', { signal: signal() });
    h.now = T0 + 7 * DAY;
    spans(h, PASSING);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let reached = false;
    h.pages(link, {
      '': page(ids.slice(0, 5), { next: 'p2', oldest: FEED_OLDEST[0], total: 15 }),
      p2: page(ids.slice(5, 10), { next: 'p3', oldest: FEED_OLDEST[1] }),
      p3: async () => { reached = true; await gate; return page(ids.slice(10), { oldest: FEED_OLDEST[2] }); },
    });
    const walk = h.lane.run('daily', { signal: signal() });
    await vi.waitFor(() => expect(reached).toBe(true));
    // The CLI's walk trips while this one waits, on a host whose clock is a second behind.
    const again = { at: h.now - 1_000, until: h.now - 1_000 + 14 * DAY, reason: 'ratio' as const };
    await h.store.markTrip(link.linkId, again, h.now - 1_000);
    release();
    expect(await walk).toMatchObject({ set: 0, tripLatched: 1, ended: null });
    expect(h.markers()).toEqual({ [link.linkId]: again });
    expect(flagged(h)).toEqual([]);
  });

  // Review round 2: only a walk that matched D1 rows and passed a ratio check on its final totals is evidence
  // that the feed is members-like again.
  it('an empty walk, or one whose matches were all flagged already, leaves the marker in place', async () => {
    const h = harness();
    const { link, ids } = rising(h);
    await h.lane.run('daily', { signal: signal() });
    expect(Object.keys(h.markers())).toEqual([link.linkId]);
    // A week later (its walk day) page 1 answers empty: the walk is unjudged and the marker stays.
    h.now = T0 + 7 * DAY;
    h.pages(link, { '': page([], { total: 0 }) });
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ set: 0, walksUnjudged: 1 });
    expect(Object.keys(h.markers())).toEqual([link.linkId]);
    // A backfill walk whose rows are all flagged already (no totalResults) passes but checks no ratio.
    for (const r of h.rows) if (ids.includes(r.videoId)) r.flagged = true;
    h.pages(link, {
      '': page(ids.slice(0, 5), { next: 'p2', oldest: FEED_OLDEST[0] }),
      p2: page(ids.slice(5, 10), { next: 'p3', oldest: FEED_OLDEST[1] }),
      p3: page(ids.slice(10), { oldest: FEED_OLDEST[2] }),
    });
    expect(await h.lane.run('backfill-members', { signal: signal() })).toMatchObject({ set: 0, breakers: 0, matched: 15 });
    expect(Object.keys(h.markers())).toEqual([link.linkId]);
    expect(h.logged('availability: trip marker cleared')).toHaveLength(0);
  });

  it('a held look with nothing to set is neither counted nor logged as holding sets', async () => {
    const h = harness();
    const { ids } = rising(h);
    await h.lane.run('daily', { signal: signal() });
    // Page 1's rows get flagged (by hand, say): the next event look has nothing to hold.
    for (const r of h.rows) if (ids.slice(0, 5).includes(r.videoId)) r.flagged = true;
    expect(await eventRun(h)).toMatchObject({ units: 1, set: 0, tripLatched: 0 });
    expect(h.logged('availability: trip marker holds sets')).toHaveLength(0);
  });

  it('a dry run honours a marker but writes none', async () => {
    const h = harness();
    rising(h);
    expect(await h.lane.run('daily', { signal: signal(), dryRun: true })).toMatchObject({ set: 0, breakers: 1 });
    expect(h.store.markTrip).not.toHaveBeenCalled();
    expect(h.tripRow.state).toBeNull();
    await h.lane.run('daily', { signal: signal() });
    expect(await h.make().run('event', { signal: signal(), dryRun: true })).toMatchObject({ dryRun: true, set: 0, tripLatched: 1 });
    expect(h.store.markTrip).toHaveBeenCalledTimes(1);
  });

  it('reads past malformed or expired entries: the live ones still hold, and the mark keeps them', async () => {
    const h = harness();
    const { link } = rising(h);
    const other = uuid('77777777', 1);
    h.tripRow.state = JSON.stringify({ v: 1, links: {
      [link.linkId]: { at: T0 - DAY, until: T0 + DAY, reason: 'ratio' },
      [uuid('55555555', 1)]: 'not a marker',
      [uuid('55555555', 2)]: { at: T0 - DAY, until: 'later', reason: 'ratio' },
      [uuid('55555555', 3)]: { at: T0 - 20 * DAY, until: T0 - DAY, reason: 'ratio' },
      [other]: { at: T0 - DAY, until: T0 + DAY, reason: 'total' },
    } });
    expect(await eventRun(h)).toMatchObject({ set: 0, tripLatched: 1 });
    expect(h.logged('availability: trip markers unreadable; starting empty')).toHaveLength(0);
  });

  // Internal review of the round-2 fixes (P3): the lane and the set statement must agree on what a live marker is,
  // or a link could be refused with no marker the lane can see, log or clear.
  it('an entry whose until is beyond the safe-integer range is no marker, for the lane and the set alike', async () => {
    const h = harness();
    const { link } = rising(h);
    h.tripRow.state = `{"v":1,"links":{"${link.linkId}":{"at":${T0 - DAY},"until":1e999,"reason":"ratio"}}}`;
    expect(await eventRun(h)).toMatchObject({ set: 5, tripLatched: 0 });
  });

  // Review round 2, finding 4: a save used to replace the whole row from the version it read and drop its change
  // after two refusals. A mark is now one statement that changes only its link's entry in whatever the row holds.
  it('a marker another process saved after this run read the row is kept, with no retry', async () => {
    const h = harness();
    const { link } = rising(h);
    const other = uuid('77777777', 1);
    // Another process (the CLI, or the other daemon during a deploy) marks a link after this run read the row.
    h.store.readTrips.mockImplementationOnce(async () => {
      const seen = { state: h.tripRow.state };
      h.tripRow.state = JSON.stringify({ v: 1, links: { [other]: { at: T0 - MIN, until: T0 + DAY, reason: 'total' } } });
      return seen;
    });
    await h.lane.run('daily', { signal: signal() });
    expect(Object.keys(h.markers()).sort()).toEqual([link.linkId, other].sort());
    expect(h.store.markTrip).toHaveBeenCalledTimes(1);
    expect(h.store.readTrips).toHaveBeenCalledTimes(1);
  });

  // Internal review of the round-2 fixes (P2): round-2 finding 4 asked that a marker that could not be saved still hold
  // page-1 sets. The process keeps it, holds with it, and saves it before its next run's first fetch.
  it('a mark that fails holds the link’s page-1 sets in this process, and its next run saves it first', async () => {
    const h = harness();
    const { link } = rising(h);
    h.store.markTrip.mockRejectedValueOnce(new Error('D1 remote operation failed'));
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ set: 0, breakers: 1, ended: { reason: 'database' } });
    expect(h.markers()).toEqual({});
    // The next event run of this process reads page 1, which passes alone: its sets are held, and the marker is saved.
    h.now += 30 * MIN;
    expect(await eventRun(h)).toMatchObject({ units: 1, set: 0, tripLatched: 1, ended: null });
    // Saved as a fresh mark (review round 3, finding 3): never with the held stamp.
    expect(h.markers()).toEqual({ [link.linkId]: { at: T0 + 30 * MIN, until: T0 + 30 * MIN + 14 * DAY, reason: 'ratio' } });
    expect(h.logged('availability: trip marker set').at(-1)?.[1]).toMatchObject({ linkId: link.linkId, retried: true });
    expect(flagged(h)).toEqual([]);
    // Saved once: the next day's page-1 run (the link is outside its walk slice) holds with the stored marker and
    // saves nothing again.
    h.store.markTrip.mockClear();
    h.now = T0 + DAY;
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ units: 1, set: 0, tripLatched: 1 });
    expect(h.store.markTrip).not.toHaveBeenCalled();
  });

  it('a held mark that still cannot be saved ends the next run before any fetch; a dry run holds without saving', async () => {
    const h = harness();
    const { link } = rising(h);
    h.store.markTrip.mockRejectedValueOnce(new Error('D1 remote operation failed'));
    await h.lane.run('daily', { signal: signal() });
    h.store.markTrip.mockRejectedValueOnce(new Error('D1 remote operation failed'));
    h.youtube.fetchMembersPage.mockClear();
    expect(await eventRun(h)).toMatchObject({ units: 0, set: 0, ended: { reason: 'database' } });
    expect(h.youtube.fetchMembersPage).not.toHaveBeenCalled();
    h.store.markTrip.mockClear();
    h.now += 30 * MIN;
    expect(await h.lane.run('event', { signal: signal(), dryRun: true })).toMatchObject({ dryRun: true, set: 0, tripLatched: 1 });
    expect(h.store.markTrip).not.toHaveBeenCalled();
    expect(h.markers()).toEqual({});
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ ended: null });
    expect(Object.keys(h.markers())).toEqual([link.linkId]);
  });

  // Internal review of the round-2 fixes (P2): the re-read after a short set ran before the set's rows were logged
  // and counted, so a failed read lost the audit lines of rows already written.
  it('rows a set wrote are logged and counted even when the re-read after a short set fails', async () => {
    const h = harness();
    const link = h.link(1, linkIn(OTHER_GROUP, 1));
    const [a, b] = [h.row(link.channelId, vid(1)), h.row(link.channelId, vid(2))];
    h.candidate(link, a, 'live');
    h.pages(link, { '': page([vid(1), vid(2)]) });
    const setMembers = h.store.setMembers.getMockImplementation()!;
    // Another process flags one of the two rows between this run's match and its set.
    h.store.setMembers.mockImplementationOnce(async (...args) => { b.flagged = true; return setMembers(...args); });
    h.store.readTrips.mockImplementationOnce(async () => ({ state: null })).mockRejectedValueOnce(new Error('D1 remote operation failed'));
    expect(await eventRun(h)).toMatchObject({ set: 1, ended: { reason: 'database' } });
    expect(h.logged('availability: members set').map(([, fields]) => (fields as { rowId: string }).rowId)).toEqual([a.rowId]);
  });

  it('a mark that fails ends the run as database; a backfill leaves the link unfinished, so the next run walks it again', async () => {
    const h = harness();
    const { link } = rising(h);
    h.store.markTrip.mockRejectedValueOnce(new Error('D1 remote operation failed'));
    const cursor: MembersBackfillCursor = { version: 2, links: {} };
    expect(await h.lane.run('backfill-members', { signal: signal(), cursor, onProgress: async () => {} }))
      .toMatchObject({ set: 0, breakers: 1, ended: { reason: 'database' } });
    expect(cursor.links[link.linkId]?.done ?? false).toBe(false);
    expect(h.markers()).toEqual({});
    expect(await h.lane.run('backfill-members', { signal: signal(), cursor, onProgress: async () => {} })).toMatchObject({ breakers: 1, ended: null });
    expect(Object.keys(h.markers())).toEqual([link.linkId]);
    expect(cursor.links[link.linkId]).toMatchObject({ done: true });
  });

  // Review round 2, finding 1: a walk of a marked link committed and cleared before its count was checked, so a short
  // answer (five of a claimed fifteen) released a feed a whole walk had judged uploads-like.
  describe('a marked link is released only by a complete walk', () => {
    /** The rising feed tripped a week ago; today (its walk day again) YouTube lists only the five page-1 ids. */
    async function shortAnswer(h: Harness, total: number | null) {
      const { link, ids } = rising(h);
      await h.lane.run('daily', { signal: signal() });
      expect(Object.keys(h.markers())).toEqual([link.linkId]);
      h.now = T0 + 7 * DAY;
      h.pages(link, { '': page(ids.slice(0, 5), { oldest: FEED_OLDEST[0], total }) });
      return { link, ids };
    }

    it.each([[15], [null]])('daily: a passing walk listing 5 items with totalResults %s sets and clears nothing', async (total) => {
      const h = harness();
      const { link } = await shortAnswer(h, total);
      expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ set: 0, cleared: 0, breakers: 0, walksUnjudged: 1 });
      expect(h.logged('availability: walk unjudged').at(-1)?.[1]).toMatchObject({ linkId: link.linkId, why: 'marked_incomplete', items: 5 });
      expect(Object.keys(h.markers())).toEqual([link.linkId]);
      expect(h.store.clearTrip).not.toHaveBeenCalled();
      expect(flagged(h)).toEqual([]);
    });

    it.each([[15], [null]])('backfill: the same walk with totalResults %s sets nothing, keeps the marker and finishes the link', async (total) => {
      const h = harness();
      const { link } = await shortAnswer(h, total);
      const cursor: MembersBackfillCursor = { version: 2, links: {} };
      expect(await h.lane.run('backfill-members', { signal: signal(), cursor, onProgress: async () => {} }))
        .toMatchObject({ set: 0, breakers: 0, walksUnjudged: 1 });
      expect(cursor.links[link.linkId]).toEqual({ done: true, newFlags: 0 });
      expect(Object.keys(h.markers())).toEqual([link.linkId]);
      expect(flagged(h)).toEqual([]);
    });

    it('an unmarked link keeps the documented tolerance: a passing walk short of totalResults still sets', async () => {
      const h = harness();
      const link = h.link(1, linkIn(TODAY_GROUP, 1));
      const ids = Array.from({ length: 5 }, (_, i) => vid(700 + i));
      for (const id of ids) h.row(link.channelId, id);
      h.pages(link, { '': page(ids, { total: 15 }) });
      expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ set: 5, walksUnjudged: 1 });
      expect(h.logged('availability: walk unjudged').at(-1)?.[1]).toMatchObject({ why: 'total_mismatch' });
    });
  });

  // Review round 3, finding 1: a clear took its stamp from the run's marker map, which another link's write replaces.
  // A marker another process saved for link A after the daily run fetched A's page 1 was learned through link C's
  // clear (or the re-read after C's short set), and A's walk, judged on that older page, removed it and set.
  describe('a clear is authorized only by the marker seen before the link’s page 1', () => {
    function twoInSlice(h: Harness) {
      const c = h.link(1, linkIn(TODAY_GROUP, 1)), a = h.link(2, linkIn(TODAY_GROUP, 2));
      const cIds = threePageFeed(h, c, PASSING, { total: 15 });
      // A's answer: one complete page that passes (5 of a span of 30).
      const aIds = Array.from({ length: 5 }, (_, i) => vid(700 + i));
      for (const id of aIds) h.row(a.channelId, id);
      h.pages(a, { '': page(aIds, { oldest: FEED_OLDEST[0], total: 5 }) });
      const aRows = () => h.rows.filter(r => r.channelId === a.channelId && r.flagged).length;
      return { c, a, cIds, aRows };
    }
    const newer = (at: number) => ({ at, until: at + 14 * DAY, reason: 'ratio' as const });

    it('a newer marker learned through another link’s clear is not cleared by the older page', async () => {
      const h = harness();
      const { c, a, cIds, aRows } = twoInSlice(h);
      h.tripRow.state = JSON.stringify({ v: 1, links: { [c.linkId]: { at: T0 - 8 * DAY, until: T0 + 6 * DAY, reason: 'ratio' } } });
      const a1 = newer(T0 + MIN);
      // While the daily run waits on C's page 2 (A's page 1 already fetched), the CLI's walk of A trips and saves a1.
      h.pages(c, {
        '': page(cIds.slice(0, 5), { next: 'p2', oldest: FEED_OLDEST[0], total: 15 }),
        p2: async () => { await h.store.markTrip(a.linkId, a1, a1.at); return page(cIds.slice(5, 10), { next: 'p3', oldest: FEED_OLDEST[1] }); },
        p3: page(cIds.slice(10), { oldest: FEED_OLDEST[2] }),
      });
      expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ set: 15, tripLatched: 1, ended: null });
      expect(h.markers()).toEqual({ [a.linkId]: a1 });
      expect(aRows()).toBe(0);
    });

    it('a newer marker learned through the re-read after another link’s short set is not cleared either', async () => {
      const h = harness();
      const { c, a, cIds, aRows } = twoInSlice(h);
      const a1 = newer(T0 + MIN);
      // No markers at the start. The CLI flags one of C's rows and saves a1 for A while the daily run waits on C's
      // page 2, so C's set comes back short and the run reads the markers again.
      h.pages(c, {
        '': page(cIds.slice(0, 5), { next: 'p2', oldest: FEED_OLDEST[0], total: 15 }),
        p2: async () => {
          h.rows.find(r => r.videoId === cIds[0])!.flagged = true;
          await h.store.markTrip(a.linkId, a1, a1.at);
          return page(cIds.slice(5, 10), { next: 'p3', oldest: FEED_OLDEST[1] });
        },
        p3: page(cIds.slice(10), { oldest: FEED_OLDEST[2] }),
      });
      expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ set: 14, tripLatched: 1, ended: null });
      expect(h.store.clearTrip).not.toHaveBeenCalled();
      expect(h.markers()).toEqual({ [a.linkId]: a1 });
      expect(aRows()).toBe(0);
    });
  });

  // Review round 3, finding 3: a held mark was saved again with its old stamp, over a newer marker another process
  // had saved since, so a walk that had read the old stamp could clear it.
  it('a held mark is saved as a fresh mark: an older stamp never comes back for a walk that read it to clear', async () => {
    const h = harness();
    const { link, ids } = rising(h);
    const mark = h.store.markTrip.getMockImplementation()!;
    // The daemon's walk trips; its mark commits but the acknowledgement is lost, so the daemon holds it.
    h.store.markTrip.mockImplementationOnce(async (...args) => { await mark(...args); throw new Error('D1 remote operation failed'); });
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ breakers: 1, ended: { reason: 'database' } });
    const held = { at: T0, until: T0 + 14 * DAY, reason: 'ratio' };
    expect(h.markers()).toEqual({ [link.linkId]: held });
    // Another process's walk reads that marker and waits on page 3 of an answer that now passes whole.
    h.now = T0 + 10 * MIN;
    spans(h, PASSING);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let reached = false;
    h.pages(link, {
      '': page(ids.slice(0, 5), { next: 'p2', oldest: FEED_OLDEST[0], total: 15 }),
      p2: page(ids.slice(5, 10), { next: 'p3', oldest: FEED_OLDEST[1] }),
      p3: async () => { reached = true; await gate; return page(ids.slice(10), { oldest: FEED_OLDEST[2] }); },
    });
    const walker = h.make().run('daily', { signal: signal() });
    await vi.waitFor(() => expect(reached).toBe(true));
    // A third process trips the link meanwhile, then the daemon's next run saves its held mark.
    const b = { at: T0 + 10 * MIN, until: T0 + 10 * MIN + 14 * DAY, reason: 'ratio' as const };
    await h.store.markTrip(link.linkId, b, b.at);
    h.now = T0 + 30 * MIN;
    expect(await eventRun(h)).toMatchObject({ set: 0, tripLatched: 1, ended: null });
    const stored = h.markers()[link.linkId]!;
    expect(stored.at).toBe(T0 + 30 * MIN);
    expect(stored.until).toBeGreaterThanOrEqual(b.until);
    release();
    expect(await walker).toMatchObject({ set: 0, tripLatched: 1, ended: null });
    expect(h.markers()[link.linkId]).toEqual(stored);
    expect(flagged(h)).toEqual([]);
  });

  // Review round 2, finding 3: the run's marker snapshot is read once, so a marker another process saved while a
  // page-1 look waited for YouTube was not seen. The set statement now checks the stored marker itself.
  it('a marker the CLI backfill saves while an event look is in flight still holds that look’s sets', async () => {
    const h = harness();
    const { link, ids } = rising(h);
    const first = page(ids.slice(0, 5), { next: 'p2', oldest: FEED_OLDEST[0], total: 15 });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let lookups = 0;
    h.pages(link, {
      '': async () => { lookups += 1; if (lookups === 1) await gate; return first; },
      p2: page(ids.slice(5, 10), { next: 'p3', oldest: FEED_OLDEST[1] }),
      p3: page(ids.slice(10), { oldest: FEED_OLDEST[2] }),
    });
    const daemon = h.make(), cli = h.make();
    const look = eventRun(h, daemon);
    await vi.waitFor(() => expect(lookups).toBe(1));
    expect(h.store.readTrips).toHaveBeenCalledTimes(1);
    expect(await cli.run('backfill-members', { signal: signal() })).toMatchObject({ set: 0, breakers: 1 });
    expect(Object.keys(h.markers())).toEqual([link.linkId]);
    release();
    expect(await look).toMatchObject({ set: 0, breakers: 0, tripLatched: 1 });
    expect(flagged(h)).toEqual([]);
    expect(h.logged('availability: trip marker refused sets')[0]?.[1]).toMatchObject({ linkId: link.linkId, reason: 'ratio' });
  });

  it('an unreadable state row is replaced on the next save, never a stuck lane', async () => {
    const h = harness();
    const { link } = rising(h);
    h.tripRow.state = 'not json';
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ ended: null, breakers: 1 });
    expect(h.logged('availability: trip markers unreadable; starting empty')).toHaveLength(1);
    expect(Object.keys(h.markers())).toEqual([link.linkId]);
  });

  it('a failed read ends the run as database before any fetch; a run with nothing to fetch reads nothing', async () => {
    const h = harness();
    rising(h);
    h.store.readTrips.mockRejectedValueOnce(new Error('D1 remote operation failed'));
    expect(await eventRun(h)).toMatchObject({ ended: { reason: 'database' }, units: 0, set: 0 });
    h.store.readTrips.mockRejectedValueOnce(new Error('D1 remote operation failed'));
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ ended: { reason: 'database' }, units: 0 });
    expect(h.youtube.fetchMembersPage).not.toHaveBeenCalled();
    h.store.readTrips.mockClear();
    h.clearCandidates();
    expect(await eventRun(h, h.make())).toMatchObject({ ended: null, units: 0 });
    expect(h.store.readTrips).not.toHaveBeenCalled();
  });

  // Review round 2: the row is read just before a run's first fetch, after the cached, backed-off and multi-link skips.
  it('a run whose due links are all cached as no-members reads nothing', async () => {
    const h = harness();
    const link = h.link(1, linkIn(OTHER_GROUP, 1));
    h.candidate(link, h.row(link.channelId, vid(1)), 'live');
    expect(await eventRun(h)).toMatchObject({ units: 1, noMembers: 1 });
    expect(h.store.readTrips).toHaveBeenCalledTimes(1);
    h.store.readTrips.mockClear();
    // A new candidate pair of the cached link is due, but the link is not fetched for 24 h.
    h.candidate(link, h.row(link.channelId, vid(2)), 'scheduled');
    h.now += 30 * MIN;
    expect(await eventRun(h)).toMatchObject({ units: 0, cachedSkipped: 1 });
    expect(await h.lane.run('daily', { signal: signal() })).toMatchObject({ units: 0, cachedSkipped: 1 });
    expect(h.store.readTrips).not.toHaveBeenCalled();
  });
});

// Review round 1, finding 8: the event lane's bound per Pacific quota day is cadence × the per-run cap, not a
// durable counter. One process starts event runs at least 30 minutes apart, the first 30 minutes after boot, so a
// day of L hours sees at most 16·L units from runs that start inside it (a run's 120 s tail charged past midnight
// and one deploy overlap add at most one run: 8 × (2L + 1) = 376/392/408). This pins the cadence those figures rest on.
describe('budget per Pacific day', () => {
  // [Pacific midnight, next Pacific midnight) for a 23-, 24- and 25-hour day (US DST 2026-03-08 and 2026-11-01).
  const days = [
    ['2026-03-08T08:00:00.000Z', '2026-03-09T07:00:00.000Z', 23],
    ['2026-11-04T08:00:00.000Z', '2026-11-05T08:00:00.000Z', 24],
    ['2026-11-01T07:00:00.000Z', '2026-11-02T08:00:00.000Z', 25],
  ] as const;

  /** Nine single-link channels with fresh rows on every call: every event run has more than 8 links of work. */
  function busy(h: Harness) {
    const links = Array.from({ length: 9 }, (_, i) => h.link(i + 1));
    let n = 0;
    h.store.selectEventCandidates.mockImplementation(async () => links.map(l => ({ rowId: uuid('44444444', ++n),
      channelId: l.channelId, linkId: l.linkId, platformChannelId: l.platformChannelId, platformVideoId: vid(n), phase: 'live' as const })));
    const at: number[] = [];
    h.youtube.fetchMembersPage.mockImplementation(async () => { at.push(h.now); return page([]); });
    return at;
  }

  it.each(days)('one process spends at most 8 units per 30 minutes: %s to %s is %i h, 16 units an hour', async (from, to, hours) => {
    const lo = Date.parse(from), hi = Date.parse(to);
    expect(youtubeQuotaDay(new Date(lo - 1))).not.toBe(youtubeQuotaDay(new Date(lo)));
    expect(youtubeQuotaDay(new Date(hi - 1))).not.toBe(youtubeQuotaDay(new Date(hi)));
    expect((hi - lo) / HOUR).toBe(hours);
    const h = harness();
    const at = busy(h);
    h.now = lo - AVAILABILITY_BOOT_DELAY_MS;
    h.lane.armEventRuns(h.now);
    for (; h.now < hi + HOUR; h.now += 5_000) if (h.lane.isEventRunDue()) await h.lane.runEventIfDue(signal());
    expect(at.filter(t => t >= lo && t < hi)).toHaveLength(16 * hours);
  });

  it('a restart never shortens the 30-minute spacing: each boot waits 30 minutes before its first run', async () => {
    const lo = Date.parse(days[2][0]), hi = Date.parse(days[2][1]);
    const h = harness({ random: 0.999 });
    const at = busy(h);
    const starts: number[] = [];
    let lane = h.make();
    for (h.now = lo; h.now < hi; h.now += 5_000) {
      // A restart every 37 minutes, at whatever point of the 30-minute cycle it falls.
      if ((h.now - lo) % (37 * MIN) === 0) { lane = h.make(); lane.armEventRuns(h.now); }
      if (lane.isEventRunDue()) { starts.push(h.now); await lane.runEventIfDue(signal()); }
    }
    expect(starts.length).toBeGreaterThan(0);
    for (let i = 1; i < starts.length; i++) expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(AVAILABILITY_EVENT_INTERVAL_MS);
    expect(at.length).toBeLessThanOrEqual(8 * starts.length);
    expect(at.length).toBeLessThanOrEqual(16 * 25);
  });
});

describe('changes, daily entry and logs', () => {
  it('takeChanged returns sets and clears from any mode since the last call, then 0', async () => {
    const h = harness();
    const link = h.link(1, linkIn(TODAY_GROUP, 1));
    h.row(link.channelId, vid(1));
    h.row(link.channelId, vid(9), { flagged: true });
    h.pages(link, { '': page([vid(1)], { total: 1 }) });
    await h.lane.run('daily', { signal: signal() });
    expect(h.lane.takeChanged()).toBe(2);
    expect(h.lane.takeChanged()).toBe(0);
  });

  it('runDaily rejects on an ending error unless it is quota_exceeded or the parent aborted, and resolves when skipped', async () => {
    const h = harness();
    const link = h.link(1);
    h.pages(link, { '': coded('unauthorized') });
    await expect(h.lane.runDaily({ signal: signal() })).rejects.toThrow(/unauthorized/);
    h.pages(link, { '': coded('quota_exceeded') });
    await expect(h.lane.runDaily({ signal: signal() })).resolves.toMatchObject({ ended: { reason: 'quota_exceeded' } });
    await expect(h.lane.runDaily({ signal: signal() })).resolves.toMatchObject({ skipped: 'latched' });
    const ctrl = new AbortController();
    ctrl.abort();
    h.now = NEXT_PACIFIC_DAY;
    await expect(h.lane.runDaily({ signal: ctrl.signal })).resolves.toMatchObject({ ended: { reason: 'aborted' } });
  });

  it('dailyJobState passes the store row through', async () => {
    const h = harness();
    h.store.readDailyJob.mockResolvedValueOnce({ status: 'running', startedAt: stamp(T0), finishedAt: null } as never);
    expect(await h.lane.dailyJobState()).toEqual({ status: 'running', startedAt: stamp(T0), finishedAt: null });
  });

  it('logs the members probe exactly once per lane, on the first page with items, with the four P1 fields and the token checks', async () => {
    const h = harness();
    const empty = h.link(4);
    const a = h.link(1), b = h.link(2), c = h.link(3);
    h.pages(empty, { '': page([]) });
    h.pages(a, { '': absent() });
    h.pages(b, { '': page([vid(1), vid(2)], { next: 'p2', total: 7, all: false }), p2: page([vid(3)]) });
    h.pages(c, { '': page([vid(4)]) });
    await h.lane.run('backfill-members', { signal: signal() });
    await h.lane.run('daily', { signal: signal() });
    const probes = h.logged('availability: members probe');
    expect(probes).toHaveLength(1);
    expect(probes[0]![1]).toEqual({ mode: 'backfill-members', linkId: b.linkId, items: 2, hasTotalResults: true,
      totalResults: 7, allPublishedAt: false, hasNextPageToken: true, nextPageTokenLength: 2, nextPageTokenSendable: true });
    // The empty page came first and did not use the probe up.
    expect(h.fetched()[0]).toBe(`${empty.platformChannelId}:`);
  });

  it('the probe reports a null token length on a last page', async () => {
    const h = harness();
    const link = h.link(1);
    h.pages(link, { '': page([vid(1)]) });
    await h.lane.run('daily', { signal: signal() });
    const probes = h.logged('availability: members probe');
    expect(probes).toHaveLength(1);
    expect(probes[0]![1]).toMatchObject({ hasNextPageToken: false, nextPageTokenLength: null, nextPageTokenSendable: null });
  });

  it('the probe reports a token the adapter could not send back', async () => {
    const h = harness();
    const link = h.link(1);
    h.pages(link, { '': page([vid(1)], { next: 'a/b=' }) });
    await h.lane.run('backfill-members', { signal: signal() });
    expect(h.logged('availability: members probe')[0]?.[1]).toMatchObject({ nextPageTokenLength: 4, nextPageTokenSendable: false });
  });

  it('every run logs availability: swept with the coverage counter', async () => {
    const h = harness();
    const link = h.link(1);
    h.row(link.channelId, vid(1));
    h.pages(link, { '': page([vid(1), vid(2), vid(3)]) });
    await h.lane.run('daily', { signal: signal() });
    const swept = h.logged('availability: swept');
    expect(swept).toHaveLength(1);
    expect(swept[0]![1]).toMatchObject({ mode: 'daily', uumoNotInD1: 2, matched: 1, set: 1, units: 1, links: 1 });
  });

  it('never reports to Sentry: the lane module does not import it', async () => {
    const { readFileSync } = await import('node:fs');
    const source = readFileSync(new URL('./youtube-availability.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/captureWorkerError|sentry/i);
  });
});
