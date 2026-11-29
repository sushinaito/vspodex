/**
 * tsukimi-worker youtube-availability (contract-pr1 §2.3). The CLI drives the real
 * lane over a fake store, adapter and clock; nothing here reaches YouTube or D1.
 *
 * Failure modes: a PR 2 flag or a malformed argument must fail before any I/O; the
 * CLI must not overlap a running daily job (unless its row is stale), must not
 * backfill before the daily job has succeeded, and must not start without
 * background headroom for its whole --max-units; a dry run must write nothing at all.
 *
 * Added after review round 1: --state (version 2) records each link a run reached, done or not, and an
 * unfinished link is walked again from page 1 and judged whole; a version 1 file (a mid-walk page token) is
 * refused; a backfill needs at least 20 units (one whole walk); and the cap's count is saved before each set is
 * sent, so no failure between the D1 write and the file write can let a rerun pass 200 new flags.
 *
 * Added after the internal review of the round-1 fixes: the count is the call's video ids saved as `pending`, so a
 * rerun sends the still-unflagged ones again without counting them twice; a malformed `pending` is refused.
 *
 * After the PR #1609 review, round 3 (finding 2): a version 1 file is refused like any unknown version, with no
 * instruction to delete it. Version 1 existed only in this PR's first commit and was never run.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlatformError } from '@tsukimi/platform';

const stubs = vi.hoisted(() => ({ pushes: [] as string[][] }));
vi.mock('../lib/log', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, sleep: async () => undefined }));
vi.mock('../lib/revalidate', async importOriginal => ({
  ...await importOriginal<typeof import('../lib/revalidate')>(),
  pushRevalidate: async (tags: string[]) => { stubs.pushes.push(tags); },
}));

import { parseYouTubeAvailabilityArgs, runYouTubeAvailability } from './youtube-availability';
import { createYouTubeAvailabilityLane } from '../lib/youtube-availability';
import { log } from '../lib/log';

const MIN = 60_000;
const T0 = Date.parse('2026-11-05T20:00:00.000Z');
const stamp = (ms: number) => new Date(ms).toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');
const uuid = (prefix: string, n: number) => `${prefix}-0000-4000-8000-${String(n).padStart(12, '0')}`;
const uc = (n: number) => 'UC' + String(n).padStart(22, '0');
const vid = (n: number) => 'v' + String(n).padStart(10, '0');
const page = (ids: string[], next: string | null = null) =>
  ({ noMembers: false as const, ids, oldestPublishedAt: '2026-09-01T00:00:00.000Z', allPublishedAt: true, nextPageToken: next, totalResults: null });

function harness(o: { job?: { status: 'running' | 'ok' | 'failed' | null; startedAt: string | null }; quota?: Record<string, unknown> } = {}) {
  const rows: Array<{ rowId: string; channelId: string; videoId: string; flagged: boolean }> = [];
  const links = [1, 2, 3].map(n => ({ linkId: uuid('11111111', n), channelId: uuid('22222222', n), channelSlug: `talent-${n}`, platformChannelId: uc(n) }));
  const pages = new Map<string, Record<string, unknown>>();
  const trips: { state: string | null } = { state: null };
  const store = {
    selectEventCandidates: vi.fn(async () => []),
    selectLinks: vi.fn(async () => links.map(l => ({ ...l }))),
    matchPage: vi.fn(async (channelId: string, ids: readonly string[]) => rows
      .filter(r => r.channelId === channelId && ids.includes(r.videoId))
      .map(r => ({ rowId: r.rowId, platformVideoId: r.videoId, isMembersOnly: r.flagged }))),
    spanCount: vi.fn(async () => 1_000),
    setMembers: vi.fn(async (channelId: string, _linkId: string, ids: readonly string[]) => rows
      .filter(r => r.channelId === channelId && ids.includes(r.videoId) && !r.flagged)
      .map(r => { r.flagged = true; return r.rowId; })),
    selectFlagged: vi.fn(async () => ({ rows: [], truncated: false })),
    clearMembers: vi.fn(async () => []),
    readDailyJob: vi.fn(async () => ({ finishedAt: null, ...(o.job ?? { status: 'ok' as const, startedAt: stamp(T0 - 20 * 60 * MIN) }) })),
    readTrips: vi.fn(async () => ({ ...trips })),
    markTrip: vi.fn(async (linkId: string, marker: { at: number; until: number; reason: string }) => {
      const links = trips.state === null ? {} : (JSON.parse(trips.state) as { links: Record<string, unknown> }).links;
      trips.state = JSON.stringify({ v: 1, links: { ...links, [linkId]: marker } });
      return trips.state;
    }),
    clearTrip: vi.fn(async () => null),
  };
  const youtube = {
    fetchMembersPage: vi.fn(async (id: string, opts: { pageToken?: string } = {}) => {
      const entry = pages.get(id)?.[opts.pageToken ?? ''];
      if (entry instanceof Error) throw entry;
      return entry ?? { noMembers: true, reason: 'playlistNotFound' };
    }),
  };
  const snapshot = { unitsUsed: 1_000, backgroundUnitsUsed: 1_000, backgroundLimit: 50_680, limit: 60_000, pct: 0.02,
    mode: 'normal', fetchedAt: T0, usageDate: '2026-11-05', ...o.quota };
  const quotaSnapshot = vi.fn(async () => ({ ...snapshot })) as never;
  const lane = createYouTubeAvailabilityLane({ store: store as never, youtube: youtube as never, quotaSnapshot,
    now: () => T0, log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } });
  const run = (args: string[]) => runYouTubeAvailability({ signal: new AbortController().signal, lane, quotaSnapshot, args, now: () => T0 });
  const fetched = () => youtube.fetchMembersPage.mock.calls.map(([id, opts]) => `${id}:${(opts as { pageToken?: string } | undefined)?.pageToken ?? ''}`);
  return { rows, links, pages, store, youtube, lane, run, fetched };
}
const writes = (h: ReturnType<typeof harness>) => h.store.setMembers.mock.calls.length + h.store.clearMembers.mock.calls.length;
const flagged = (h: ReturnType<typeof harness>) => h.rows.filter(r => r.flagged).map(r => r.videoId).sort();

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'youtube-availability-cli-')); stubs.pushes.length = 0; vi.clearAllMocks(); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); vi.unstubAllEnvs(); });

describe('parseYouTubeAvailabilityArgs', () => {
  it('reads every mode with its default unit budget', () => {
    expect(parseYouTubeAvailabilityArgs(['--mode', 'run'])).toEqual({ mode: 'run', channelSlugs: [], maxUnits: 10, dryRun: false, statePath: null });
    expect(parseYouTubeAvailabilityArgs(['--mode', 'daily'])).toMatchObject({ mode: 'daily', maxUnits: 150 });
    expect(parseYouTubeAvailabilityArgs(['--mode', 'backfill-members', '--state', 'cursor.json', '--dry-run', '--max-units', '300']))
      .toEqual({ mode: 'backfill-members', channelSlugs: [], maxUnits: 300, dryRun: true, statePath: 'cursor.json' });
    expect(parseYouTubeAvailabilityArgs(['--channel', 'aizawa-ema', '--mode', 'daily', '--channel', 'kaga-nazuna', '--max-units', '1']))
      .toEqual({ mode: 'daily', channelSlugs: ['aizawa-ema', 'kaga-nazuna'], maxUnits: 1, dryRun: false, statePath: null });
  });

  it.each([
    ['no mode', []],
    ['an unknown mode', ['--mode', 'all']],
    ['the PR 2 mode backfill-unavailable', ['--mode', 'backfill-unavailable']],
    ['the PR 2 flag --max-oembed', ['--mode', 'daily', '--max-oembed', '5']],
    ['an unknown flag', ['--mode', 'daily', '--apply']],
    ['a positional argument', ['--mode', 'daily', 'aizawa-ema']],
    ['a repeated --mode', ['--mode', 'daily', '--mode', 'run']],
    ['a repeated --dry-run', ['--mode', 'daily', '--dry-run', '--dry-run']],
    ['a missing value', ['--mode', 'daily', '--max-units']],
    ['--max-units 0', ['--mode', 'daily', '--max-units', '0']],
    ['--max-units 301', ['--mode', 'daily', '--max-units', '301']],
    ['a fractional --max-units', ['--mode', 'daily', '--max-units', '1.5']],
    ['a non-numeric --max-units', ['--mode', 'daily', '--max-units', '1e2']],
    ['a slug with upper case', ['--mode', 'daily', '--channel', 'Aizawa-Ema']],
    ['a slug with an underscore', ['--mode', 'daily', '--channel', 'aizawa_ema']],
    ['a slug over 64 characters', ['--mode', 'daily', '--channel', 'a'.repeat(65)]],
    ['--state with daily', ['--mode', 'daily', '--state', 'cursor.json']],
    ['--state with run', ['--mode', 'run', '--state', 'cursor.json']],
    ['an empty --state', ['--mode', 'backfill-members', '--state', '']],
    ['a backfill --max-units under one whole walk', ['--mode', 'backfill-members', '--max-units', '19']],
  ])('refuses %s', (_label, args) => {
    expect(() => parseYouTubeAvailabilityArgs(args)).toThrow(/youtube-availability/);
  });

  it('a backfill takes --max-units 20 (one whole walk); other modes take less', () => {
    expect(() => parseYouTubeAvailabilityArgs(['--mode', 'backfill-members', '--max-units', '19'])).toThrow(/at least 20/);
    expect(parseYouTubeAvailabilityArgs(['--mode', 'backfill-members', '--max-units', '20'])).toMatchObject({ maxUnits: 20 });
    expect(parseYouTubeAvailabilityArgs(['--mode', 'daily', '--max-units', '19'])).toMatchObject({ maxUnits: 19 });
  });
});

describe('refusals before any provider call', () => {
  it('refuses while the daily job is running and its row is under 90 minutes old; a stale row does not block', async () => {
    const fresh = harness({ job: { status: 'running', startedAt: stamp(T0 - 89 * MIN) } });
    await expect(fresh.run(['--mode', 'daily'])).rejects.toThrow(/running/);
    expect(fresh.youtube.fetchMembersPage).not.toHaveBeenCalled();
    const unknownStart = harness({ job: { status: 'running', startedAt: null } });
    await expect(unknownStart.run(['--mode', 'run'])).rejects.toThrow(/running/);
    const stale = harness({ job: { status: 'running', startedAt: stamp(T0 - 91 * MIN) } });
    await expect(stale.run(['--mode', 'daily'])).resolves.toMatchObject({ mode: 'daily', ended: null });
    expect(stale.youtube.fetchMembersPage).toHaveBeenCalled();
  });

  it.each([[null], ['failed'], ['running']] as const)('refuses a backfill while the latest daily status is %s', async (status) => {
    const h = harness({ job: { status, startedAt: stamp(T0 - 3 * 60 * MIN) } });
    await expect(h.run(['--mode', 'backfill-members'])).rejects.toThrow(/backfill/);
    expect(h.youtube.fetchMembersPage).not.toHaveBeenCalled();
  });

  it.each([
    ['the quota mode is not normal', { mode: 'live-only' }, ['--mode', 'run']],
    ['used + maxUnits reaches 0.75 of the background limit', { backgroundUnitsUsed: 740, backgroundLimit: 1_000 }, ['--mode', 'run']],
    ['a large --max-units would pass it', { backgroundUnitsUsed: 600, backgroundLimit: 1_000 }, ['--mode', 'daily']],
    ['the reading is not a number', { backgroundUnitsUsed: NaN }, ['--mode', 'run']],
  ])('refuses when %s', async (_label, quota, args) => {
    const h = harness({ quota });
    await expect(h.run(args)).rejects.toThrow(/headroom|quota/);
    expect(h.youtube.fetchMembersPage).not.toHaveBeenCalled();
  });

  it('allows a run that stays under the headroom line', async () => {
    const h = harness({ quota: { backgroundUnitsUsed: 739, backgroundLimit: 1_000 } });
    await expect(h.run(['--mode', 'run'])).resolves.toMatchObject({ mode: 'event' });
  });

  it('refuses a state file with an unknown version or shape before any provider call', async () => {
    const h = harness();
    const path = join(dir, 'cursor.json');
    writeFileSync(path, JSON.stringify({ version: 3, links: {} }));
    await expect(h.run(['--mode', 'backfill-members', '--state', path])).rejects.toThrow(/state/);
    writeFileSync(path, JSON.stringify({ version: 2, links: { x: { done: 'no', newFlags: 0 } } }));
    await expect(h.run(['--mode', 'backfill-members', '--state', path])).rejects.toThrow(/state/);
    writeFileSync(path, JSON.stringify({ version: 2, links: { x: { done: false, newFlags: -1 } } }));
    await expect(h.run(['--mode', 'backfill-members', '--state', path])).rejects.toThrow(/state/);
    // pending: the video ids of a set call not yet acknowledged, at most 50 distinct ids.
    for (const pending of ['v0000000001', [], ['short'], [vid(1), vid(1)], Array.from({ length: 51 }, (_, i) => vid(i))]) {
      writeFileSync(path, JSON.stringify({ version: 2, links: { x: { done: false, newFlags: 0, pending } } }));
      await expect(h.run(['--mode', 'backfill-members', '--state', path])).rejects.toThrow(/malformed state/);
    }
    writeFileSync(path, '{not json');
    await expect(h.run(['--mode', 'backfill-members', '--state', path])).rejects.toThrow(/state/);
    expect(h.youtube.fetchMembersPage).not.toHaveBeenCalled();
  });

  // Review round 3, finding 2: version 1 (bf6f3150) was never released or run, so no such file can exist, and a
  // conversion could not know what an interrupted v1 run wrote. It is refused like any unknown version, and the
  // message gives no instruction to delete the file.
  it('refuses a version 1 state file before any provider call and leaves it as it was', async () => {
    const h = harness();
    const path = join(dir, 'cursor.json');
    const text = JSON.stringify({ version: 1, links: { [h.links[0]!.linkId]: { pageToken: 'p3', pages: 2, done: false, newFlags: 150 } } });
    writeFileSync(path, text);
    const refusal = h.run(['--mode', 'backfill-members', '--state', path]);
    await expect(refusal).rejects.toThrow(/unknown state file version .*nothing was run/);
    await expect(refusal).rejects.not.toThrow(/delete|remove/i);
    expect(h.youtube.fetchMembersPage).not.toHaveBeenCalled();
    expect(readFileSync(path, 'utf8')).toBe(text);
  });
});

describe('runs', () => {
  it('maps --mode run to the event lane run and logs the result', async () => {
    const h = harness();
    const spy = vi.spyOn(h.lane, 'run');
    await h.run(['--mode', 'run', '--channel', 'talent-2']);
    expect(spy).toHaveBeenCalledWith('event', expect.objectContaining({ maxUnits: 10, dryRun: false, channelSlugs: ['talent-2'] }));
    expect(log.info).toHaveBeenCalledWith('youtube-availability: done', expect.objectContaining({ mode: 'event' }));
  });

  it('--max-units stops the run before the next fetch', async () => {
    const h = harness();
    for (const link of h.links) h.pages.set(link.platformChannelId, { '': page([]) });
    await expect(h.run(['--mode', 'daily', '--max-units', '2'])).resolves.toMatchObject({ units: 2, stoppedAtMaxUnits: true });
    expect(h.youtube.fetchMembersPage).toHaveBeenCalledTimes(2);
  });

  it('--state records each link a run reached (done: false until judged); an unfinished link is walked again from page 1; written atomically', async () => {
    const h = harness();
    const [a, b, c] = h.links;
    for (const n of [1, 2, 3]) h.rows.push({ rowId: uuid('33333333', n), channelId: a!.channelId, videoId: vid(n), flagged: false });
    h.pages.set(a!.platformChannelId, { '': page([vid(1)], 'p2'), p2: new PlatformError('rate limited', undefined, 'rate_limited'), p3: page([vid(3)]) });
    h.pages.set(b!.platformChannelId, { '': page([]) });
    const path = join(dir, 'cursor.json');
    await expect(h.run(['--mode', 'backfill-members', '--state', path])).resolves.toMatchObject({ set: 0, backedOff: 1 });
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ version: 2, links: {
      [a!.linkId]: { done: false, newFlags: 0 }, [b!.linkId]: { done: true, newFlags: 0 }, [c!.linkId]: { done: true, newFlags: 0 } } });
    expect(readdirSync(dir)).toEqual(['cursor.json']);
    h.youtube.fetchMembersPage.mockClear();
    h.pages.set(a!.platformChannelId, { '': page([vid(1)], 'p2'), p2: page([vid(2)], 'p3'), p3: page([vid(3)]) });
    await expect(h.run(['--mode', 'backfill-members', '--state', path])).resolves.toMatchObject({ set: 3 });
    expect(h.fetched()).toEqual(['', 'p2', 'p3'].map(t => `${a!.platformChannelId}:${t}`));
    expect(JSON.parse(readFileSync(path, 'utf8')).links[a!.linkId]).toEqual({ done: true, newFlags: 3 });
  });

  it('resumes a file whose last set call was never acknowledged: its still-unflagged ids are sent again, not counted twice', async () => {
    const h = harness();
    const [a] = h.links;
    const ids = Array.from({ length: 150 }, (_, i) => vid(300 + i));
    for (const [i, id] of ids.entries()) h.rows.push({ rowId: uuid('55555555', i + 1), channelId: a!.channelId, videoId: id, flagged: false });
    h.pages.set(a!.platformChannelId, Object.fromEntries([0, 1, 2].map(p => [p === 0 ? '' : `p${p}`, page(ids.slice(p * 50, p * 50 + 50), p < 2 ? `p${p + 1}` : null)])));
    const path = join(dir, 'cursor.json');
    // 50 sets already counted on the link's entry, and the first 50 ids sent but never acknowledged (still unflagged).
    writeFileSync(path, JSON.stringify({ version: 2, links: { [a!.linkId]: { done: false, newFlags: 50, pending: ids.slice(0, 50) } } }));
    await expect(h.run(['--mode', 'backfill-members', '--state', path])).resolves.toMatchObject({ set: 150 });
    expect(JSON.parse(readFileSync(path, 'utf8')).links[a!.linkId]).toEqual({ done: true, newFlags: 200 });
  });

  it('--max-units 21 starts a link only when it covers a whole walk; the next run takes the rest', async () => {
    const h = harness();
    const [a, b] = h.links;
    h.pages.set(a!.platformChannelId, { '': page([], 'p2'), p2: page([], 'p3'), p3: page([]) });
    h.pages.set(b!.platformChannelId, { '': page([]) });
    const path = join(dir, 'cursor.json');
    await expect(h.run(['--mode', 'backfill-members', '--state', path, '--max-units', '21'])).resolves.toMatchObject({ units: 3, stoppedAtMaxUnits: true });
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ version: 2, links: { [a!.linkId]: { done: true, newFlags: 0 } } });
    await h.run(['--mode', 'backfill-members', '--state', path, '--max-units', '21']);
    expect(Object.keys(JSON.parse(readFileSync(path, 'utf8')).links)).toHaveLength(3);
  });

  it('--state in a missing directory fails before any row is set', async () => {
    const h = harness();
    const [a] = h.links;
    h.rows.push({ rowId: uuid('33333333', 1), channelId: a!.channelId, videoId: vid(1), flagged: false });
    h.pages.set(a!.platformChannelId, { '': page([vid(1)]) });
    const path = join(dir, 'missing', 'cursor.json');
    await expect(h.run(['--mode', 'backfill-members', '--state', path])).rejects.toThrow(/database/);
    expect(writes(h)).toBe(0);
    expect(h.youtube.fetchMembersPage).toHaveBeenCalledTimes(1);
    mkdirSync(join(dir, 'missing'));
    await expect(h.run(['--mode', 'backfill-members', '--state', path])).resolves.toMatchObject({ set: 1 });
    expect(JSON.parse(readFileSync(path, 'utf8')).links[a!.linkId]).toEqual({ done: true, newFlags: 1 });
  });

  it('a state save that fails right after a verified set cannot let a rerun pass the 200 cap', async () => {
    const h = harness();
    const [a] = h.links;
    const ids = Array.from({ length: 200 }, (_, i) => vid(100 + i));
    for (const [i, id] of ids.entries()) h.rows.push({ rowId: uuid('44444444', i + 1), channelId: a!.channelId, videoId: id, flagged: false });
    h.pages.set(a!.platformChannelId, Object.fromEntries([0, 1, 2, 3].map(p =>
      [p === 0 ? '' : `p${p}`, page(ids.slice(p * 50, p * 50 + 50), p < 3 ? `p${p + 1}` : null)])));
    const path = join(dir, 'cursor.json');
    const blocker = `${path}.${process.pid}.tmp`;
    const setMembers = h.store.setMembers.getMockImplementation()!;
    let calls = 0;
    h.store.setMembers.mockImplementation(async (...args: Parameters<typeof setMembers>) => {
      const out = await setMembers(...args);
      // After the second set commits, the next state write fails (its temporary path is a directory).
      if (++calls === 2) mkdirSync(blocker);
      return out;
    });
    await expect(h.run(['--mode', 'backfill-members', '--state', path])).rejects.toThrow(/database/);
    const flaggedCount = () => h.rows.filter(r => r.flagged).length;
    const saved = () => JSON.parse(readFileSync(path, 'utf8')).links[a!.linkId] as { done: boolean; newFlags: number; pending?: string[] };
    expect(flaggedCount()).toBe(100);
    // The file holds the sets it counted plus the ids of the call it sent last (pending): together they cover every flag.
    expect(saved().newFlags + (saved().pending?.length ?? 0)).toBeGreaterThanOrEqual(flaggedCount());
    expect(saved().pending).toEqual(ids.slice(50, 100));
    rmSync(blocker, { recursive: true, force: true });
    await h.run(['--mode', 'backfill-members', '--state', path]);
    expect(flaggedCount()).toBe(200);
    expect(saved()).toEqual({ done: true, newFlags: 200 });
  });

  it('--dry-run calls no write method, writes no state file and pushes no revalidation', async () => {
    const h = harness();
    const [a] = h.links;
    h.rows.push({ rowId: uuid('33333333', 1), channelId: a!.channelId, videoId: vid(1), flagged: false });
    h.pages.set(a!.platformChannelId, { '': page([vid(1)]) });
    const path = join(dir, 'cursor.json');
    await expect(h.run(['--mode', 'backfill-members', '--state', path, '--dry-run'])).resolves.toMatchObject({ dryRun: true, set: 1 });
    expect(writes(h)).toBe(0);
    expect(existsSync(path)).toBe(false);
    expect(stubs.pushes).toEqual([]);
  });

  it('pushes the streams revalidation once when rows changed', async () => {
    const h = harness();
    const [a] = h.links;
    h.rows.push({ rowId: uuid('33333333', 1), channelId: a!.channelId, videoId: vid(1), flagged: false });
    h.pages.set(a!.platformChannelId, { '': page([vid(1)]) });
    await expect(h.run(['--mode', 'daily'])).resolves.toMatchObject({ set: 1 });
    expect(stubs.pushes).toEqual([['streams', 'list-all-channels']]);
  });

  it('throws when the run ended early, after pushing what it already changed', async () => {
    const h = harness();
    const [a, b] = h.links;
    h.rows.push({ rowId: uuid('33333333', 1), channelId: a!.channelId, videoId: vid(1), flagged: false });
    h.pages.set(a!.platformChannelId, { '': page([vid(1)]) });
    h.pages.set(b!.platformChannelId, { '': new PlatformError('forbidden', undefined, 'unauthorized') });
    await expect(h.run(['--mode', 'daily'])).rejects.toThrow(/unauthorized/);
    expect(stubs.pushes).toEqual([['streams', 'list-all-channels']]);
  });

  it('YOUTUBE_AVAILABILITY=off skips the run with no provider call or write; dry-run writes nothing', async () => {
    const h = harness();
    const [a] = h.links;
    h.rows.push({ rowId: uuid('33333333', 1), channelId: a!.channelId, videoId: vid(1), flagged: false });
    h.pages.set(a!.platformChannelId, { '': page([vid(1)]) });
    vi.stubEnv('YOUTUBE_AVAILABILITY', 'off');
    await expect(h.run(['--mode', 'backfill-members'])).resolves.toMatchObject({ skipped: 'disabled', units: 0 });
    expect(h.youtube.fetchMembersPage).not.toHaveBeenCalled();
    vi.stubEnv('YOUTUBE_AVAILABILITY', 'dry-run');
    await expect(h.run(['--mode', 'daily'])).resolves.toMatchObject({ dryRun: true, set: 1 });
    expect(writes(h)).toBe(0);
    expect(stubs.pushes).toEqual([]);
  });

  it('an unknown channel slug ends the run as invalid input and throws', async () => {
    const h = harness();
    await expect(h.run(['--mode', 'daily', '--channel', 'nobody'])).rejects.toThrow(/invalid_input/);
    expect(h.youtube.fetchMembersPage).not.toHaveBeenCalled();
  });
});
