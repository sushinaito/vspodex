import { describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type { PlatformStream } from '@tsukimi/platform';
import {
  applyChannelSnapshot,
  channelMediaRefreshCutoff,
  decodeStoredStatusMarker,
  sameInstant,
  shouldRefreshChannelMedia,
  shouldUnhideFromSnapshot,
} from './ingest';
import type { SnapshotDb, SnapshotStream } from './ingest';
import type { DB } from './index';
import { stream, streamStatusHistory, streamViewerSnapshot } from './schema';
import type { StreamStatus } from './schema';

true satisfies SnapshotStream extends PlatformStream
  ? PlatformStream extends SnapshotStream
    ? true
    : false
  : false;
true satisfies DB extends SnapshotDb ? true : false;

describe('channel media refresh cadence', () => {
  it('rolls the daily cutoff at JST midnight', () => {
    expect(channelMediaRefreshCutoff(new Date('2026-05-03T14:59:59.999Z')).toISOString()).toBe(
      '2026-05-02T15:00:00.000Z',
    );
    expect(channelMediaRefreshCutoff(new Date('2026-05-03T15:00:00.000Z')).toISOString()).toBe(
      '2026-05-03T15:00:00.000Z',
    );
  });

  it('allows one avatar/banner refresh per JST day', () => {
    const now = new Date('2026-05-03T15:10:00.000Z');

    expect(shouldRefreshChannelMedia(null, now)).toBe(true);
    expect(shouldRefreshChannelMedia(new Date('2026-05-03T14:59:59.999Z'), now)).toBe(true);
    expect(shouldRefreshChannelMedia(new Date('2026-05-03T15:00:00.000Z'), now)).toBe(false);
    expect(shouldRefreshChannelMedia(new Date('2026-05-03T15:05:00.000Z'), now)).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// applyChannelSnapshot — no-DB harness
//
// There is no Postgres rig in this package, so these tests drive
// applyChannelSnapshot with a hand-rolled stand-in for the Drizzle client that
// records the query builders it is handed. That is enough to assert the two
// things the upsert's no-op guard makes fragile: that the guard compares every
// column the upsert writes, and that the code downstream of RETURNING copes
// with the guard suppressing a row.
// ─────────────────────────────────────────────────────────────────────────────

type ExistingRow = {
  id: string;
  platformVideoId: string;
  status: StreamStatus;
  hiddenReason?: string | null;
  // The card-visible fields the visibleChanges tally compares. Optional so
  // tests that predate the tally keep reading naturally; an absent field
  // simply reads as "different", which those tests never assert on.
  title?: string | null;
  scheduledStartAt?: Date | null;
  gameNameRaw?: string | null;
};

/** Awaitable stand-in for a Drizzle query builder: resolves, and chains. */
function thenable<T, C extends object>(value: T, chain: C): Promise<T> & C {
  return Object.assign(Promise.resolve(value), chain);
}

interface FakeDbOptions {
  /** Rows the pre-fetch SELECT reports as already present. */
  existing?: ExistingRow[];
  /** Rows RETURNING reports — i.e. the ones the upsert actually wrote. */
  returning?: ExistingRow[];
  /** Rows the second SELECT (the orphaned-live scan) reports. */
  orphaned?: { id: string; platformVideoId: string; actualStartAt: Date | null }[];
}

function makeFakeDb(opts: FakeDbOptions = {}) {
  const existing = opts.existing ?? [];
  const returning = opts.returning ?? [];
  const orphaned = opts.orphaned ?? [];

  const captured = {
    upsertConfig: null as { set: Record<string, unknown>; setWhere?: SQL } | null,
    viewerSnapshotRows: [] as { streamId: string; viewers: number }[],
    historyRows: [] as { streamId: string; fromStatus: StreamStatus | null; toStatus: StreamStatus }[],
  };

  // Both SELECTs in applyChannelSnapshot read `stream`: the pre-fetch first,
  // then the orphaned-live scan. Order is the only thing that tells them apart.
  let selectCalls = 0;

  const dbi = {
    update: () => ({ set: () => ({ where: () => Promise.resolve() }) }),
    select: () => ({
      from: () => ({
        where: () => {
          selectCalls += 1;
          const rows =
            selectCalls === 1
              ? existing.map(({ status, hiddenReason, ...row }) => ({
                  ...row,
                  statusMarker: `${status}${hiddenReason === 'youtube_no_show' ? ':youtube_no_show' : ''}`,
                }))
              : orphaned;
          return thenable(rows, {
            limit: () => Promise.resolve(rows),
          });
        },
      }),
    }),
    insert: (table: unknown) => ({
      values: (rows: unknown) => {
        if (table === streamViewerSnapshot) {
          captured.viewerSnapshotRows.push(...(rows as { streamId: string; viewers: number }[]));
        }
        if (table === streamStatusHistory) {
          const list = Array.isArray(rows) ? rows : [rows];
          captured.historyRows.push(...(list as typeof captured.historyRows));
        }
        return thenable(undefined, {
          onConflictDoNothing: () => Promise.resolve(),
          onConflictDoUpdate: (config: {
            target: unknown;
            set: Record<string, unknown>;
            setWhere?: unknown;
          }) => {
            captured.upsertConfig = config as { set: Record<string, unknown>; setWhere?: SQL };
            return { returning: () => Promise.resolve(returning) };
          },
        });
      },
    }),
  } satisfies SnapshotDb;

  return { dbi, captured };
}

function makeSnapshotStream(over: Partial<SnapshotStream> = {}): SnapshotStream {
  return {
    platformVideoId: 'vid-1',
    title: 'Solo stream',
    description: 'a'.repeat(64),
    status: 'live',
    scheduledStartAt: null,
    actualStartAt: new Date('2026-05-03T12:00:00.000Z'),
    actualEndAt: null,
    thumbnailUrl: 'https://example.test/t.jpg',
    concurrentViewers: 1234,
    isMembersOnly: false,
    hasArchive: true,
    gameNameRaw: null,
    ...over,
  };
}

function renderSql(value: SQL): string {
  return new PgDialect().sqlToQuery(value).sql;
}

/** DB column name behind a Drizzle table property key (e.g. topicSlug → topic_slug). */
function columnName(key: string): string {
  const column = (stream as unknown as Record<string, { name?: string } | undefined>)[key];
  if (!column?.name) throw new Error(`no stream column for key ${key}`);
  return column.name;
}

describe('stream upsert no-op guard', () => {
  it('drops legacy Twitch schedule placeholders before persistence and tallies', async () => {
    const { dbi, captured } = makeFakeDb();

    const result = await applyChannelSnapshot(dbi, {
      channelId: 'chan-1',
      platform: 'twitch',
      streams: [
        makeSnapshotStream({
          platformVideoId: 'schedule:segment-1',
          status: 'scheduled',
          scheduledStartAt: new Date('2026-05-03T18:00:00.000Z'),
          actualStartAt: null,
          concurrentViewers: null,
          hasArchive: false,
        }),
      ],
    });

    expect(captured.upsertConfig).toBeNull();
    expect(result.scheduledCount).toBe(0);
    expect(result.inserted).toBe(0);
    expect(result.updated).toBe(0);
  });

  it('compares every column the SET clause writes, and never updated_at', async () => {
    const { dbi, captured } = makeFakeDb({
      existing: [{ id: 'row-1', platformVideoId: 'vid-1', status: 'live' }],
      returning: [{ id: 'row-1', platformVideoId: 'vid-1', status: 'live' }],
    });

    await applyChannelSnapshot(dbi, {
      channelId: 'chan-1',
      platform: 'youtube',
      streams: [makeSnapshotStream()],
    });

    const config = captured.upsertConfig;
    expect(config).not.toBeNull();
    const setWhere = config?.setWhere;
    expect(setWhere).toBeDefined();
    const predicate = renderSql(setWhere as SQL);

    // The invariant that makes this guard safe: a real change to ANY written
    // column still lands. Derived from the SET clause itself so adding a
    // column there without extending the guard fails this test.
    const setKeys = Object.keys(config?.set ?? {}).filter((key) => !['updatedAt','titleObservedAt','titleObservedHash'].includes(key));
    expect(setKeys.length).toBeGreaterThan(0);
    for (const key of setKeys) {
      const column = columnName(key);
      // The guard has to compare the column against whatever the SET clause
      // actually writes — which is not always a bare `excluded.<column>`.
      // `game_name_raw` writes a COALESCE so an ended Twitch row (helix/videos
      // carries no category) can't null out a live-captured one; comparing
      // against bare `excluded` there would make the guard fire on every poll
      // of every ended Twitch stream. Render the SET expression and require
      // the predicate to compare against exactly that.
      const setExpr = (config?.set as Record<string, SQL | undefined>)[key];
      expect(setExpr).toBeDefined();
      const written = renderSql(setExpr as SQL);
      expect(predicate).toContain(`"stream"."${column}" IS DISTINCT FROM ${written}`);
    }

    // updated_at moves on every poll by design; comparing it would make the
    // guard always true and reinstate the churn it exists to prevent.
    expect(config?.set).toHaveProperty('updatedAt');
    expect(predicate).not.toContain('updated_at');
    expect(config?.set).toHaveProperty('titleObservedAt');
    expect(config?.set).toHaveProperty('titleObservedHash');
    expect(predicate).not.toContain('title_observed_');

    // Equality-with-NULL has to read as "changed", not as unknown.
    expect(predicate).not.toMatch(/<>/);
  });

  it('clears automatic hiding only when authoritative upstream state proves visibility', async () => {
    const { dbi, captured } = makeFakeDb({
      existing: [{ id: 'row-1', platformVideoId: 'vid-1', status: 'scheduled' }],
      returning: [{ id: 'row-1', platformVideoId: 'vid-1', status: 'live' }],
    });

    await applyChannelSnapshot(dbi, {
      channelId: 'chan-1',
      platform: 'youtube',
      streams: [makeSnapshotStream()],
    });

    const config = captured.upsertConfig;
    const setExpr = (config?.set as Record<string, SQL | undefined>)['isHidden'];
    expect(setExpr).toBeDefined();
    const written = renderSql(setExpr as SQL);

    // Only the TRANSITION into live un-hides. Anything else re-writes the
    // column with its current value, so an admin's moderation hide on an
    // ended, scheduled or ALREADY-LIVE row survives the poll — the first
    // version cleared on every live tick, which reverted a hide on a live
    // stream within one 30s cycle and made live streams impossible to keep
    // hidden. A visible row compares equal, adding no churn to the guard.
    expect(written).toContain("excluded.status = 'live'");
    expect(written).toContain(`"stream"."status" is distinct from 'live'`);
    expect(written).toContain('youtube_no_show');
    expect(written).toContain('excluded.scheduled_start_at > now()');
    expect(written).toContain("excluded.status = 'ended'");
    expect(written).toContain('excluded.actual_start_at is not null');
    expect(written).toContain('excluded.has_archive = true');
    expect(written).toContain('then false');
    expect(written).toContain('else "stream"."is_hidden"');

    const reasonExpr = (config?.set as Record<string, SQL | undefined>)['hiddenReason'];
    expect(reasonExpr).toBeDefined();
    const writtenReason = renderSql(reasonExpr as SQL);
    expect(writtenReason).toContain('then null');
    expect(writtenReason).toContain('else "stream"."hidden_reason"');

    // The guard must compare against the CASE, not against a bare
    // `excluded.is_hidden` — the snapshot carries no is_hidden at all.
    expect(renderSql(config?.setWhere as SQL)).toContain(
      `"stream"."is_hidden" IS DISTINCT FROM ${written}`,
    );
  });

  it('still records a viewer snapshot for a live row the guard suppressed', async () => {
    // The upsert wrote nothing (every column identical), so RETURNING is
    // empty — the stream id has to come from the pre-fetch instead, or the
    // watch-page viewer chart gains a hole for every flat-viewer poll.
    const { dbi, captured } = makeFakeDb({
      existing: [{ id: 'row-1', platformVideoId: 'vid-1', status: 'live' }],
      returning: [],
    });

    const result = await applyChannelSnapshot(dbi, {
      channelId: 'chan-1',
      platform: 'youtube',
      streams: [makeSnapshotStream({ concurrentViewers: 1234 })],
    });

    expect(captured.viewerSnapshotRows).toEqual([{ streamId: 'row-1', viewers: 1234 }]);
    // No status change, so no history row.
    expect(captured.historyRows).toEqual([]);
    // `updated` counts matched rows, not written ones — callers key cache
    // revalidation off it.
    expect(result.updated).toBe(1);
    expect(result.liveCount).toBe(1);
  });

  it('records transitions off the snapshot rather than off RETURNING', async () => {
    const { dbi, captured } = makeFakeDb({
      existing: [{ id: 'row-1', platformVideoId: 'vid-1', status: 'scheduled' }],
      returning: [
        { id: 'row-1', platformVideoId: 'vid-1', status: 'live' },
        { id: 'row-2', platformVideoId: 'vid-2', status: 'live' },
      ],
    });

    const result = await applyChannelSnapshot(dbi, {
      channelId: 'chan-1',
      platform: 'youtube',
      streams: [
        makeSnapshotStream({ platformVideoId: 'vid-1', status: 'live' }),
        makeSnapshotStream({ platformVideoId: 'vid-2', status: 'live' }),
      ],
    });

    expect(captured.historyRows).toEqual([
      { streamId: 'row-1', fromStatus: 'scheduled', toStatus: 'live' },
      { streamId: 'row-2', fromStatus: null, toStatus: 'live' },
    ]);
    expect(result.inserted).toBe(1);
    expect(result.updated).toBe(1);
    expect(result.transitions).toBe(2);
  });
});

describe('sameInstant', () => {
  it('compares instants, not identities, and tolerates string timestamps', () => {
    const iso = '2026-05-03T12:00:00.000Z';
    expect(sameInstant(new Date(iso), new Date(iso))).toBe(true);
    expect(sameInstant(iso, new Date(iso))).toBe(true);
    expect(sameInstant(new Date(iso), new Date('2026-05-03T12:00:01.000Z'))).toBe(false);
    expect(sameInstant(null, null)).toBe(true);
    expect(sameInstant(null, new Date(iso))).toBe(false);
    expect(sameInstant(undefined, null)).toBe(true);
  });
});

describe('stored status marker', () => {
  it('adds provenance only to the rare automatic no-show representation', () => {
    expect(decodeStoredStatusMarker('live')).toEqual({ status: 'live', hiddenReason: null });
    expect(decodeStoredStatusMarker('ended:youtube_no_show')).toEqual({
      status: 'ended',
      hiddenReason: 'youtube_no_show',
    });
  });
});

describe('automatic-hide reversal policy', () => {
  const hiddenNoshow = {
    status: 'scheduled' as const,
    hiddenReason: 'youtube_no_show',
  };

  it('recognizes a no-show transition into live', () => {
    expect(shouldUnhideFromSnapshot(hiddenNoshow, makeSnapshotStream({ status: 'live' }))).toBe(true);
  });

  it('unhides a youtube_no_show when it is rescheduled into the future', () => {
    const nowMs = Date.parse('2026-09-04T00:00:00.000Z');
    expect(
      shouldUnhideFromSnapshot(
        hiddenNoshow,
        makeSnapshotStream({
          status: 'scheduled',
          scheduledStartAt: new Date('2026-09-05T00:00:00.000Z'),
          actualStartAt: null,
          hasArchive: false,
        }),
        nowMs,
      ),
    ).toBe(true);
  });

  it('unhides an ended youtube_no_show only with an actual start and archive', () => {
    const occurred = makeSnapshotStream({
      status: 'ended',
      actualStartAt: new Date('2026-09-05T00:00:00.000Z'),
      actualEndAt: new Date('2026-09-05T01:00:00.000Z'),
      hasArchive: true,
    });
    expect(shouldUnhideFromSnapshot(hiddenNoshow, occurred)).toBe(true);
    expect(
      shouldUnhideFromSnapshot(hiddenNoshow, { ...occurred, actualStartAt: null }),
    ).toBe(false);
    expect(shouldUnhideFromSnapshot(hiddenNoshow, { ...occurred, hasArchive: false })).toBe(false);
  });

  it('never treats reschedule or archive evidence as authority to undo a moderator hide', () => {
    const manualHide = { ...hiddenNoshow, hiddenReason: null };
    expect(
      shouldUnhideFromSnapshot(
        manualHide,
        makeSnapshotStream({
          status: 'scheduled',
          scheduledStartAt: new Date('2099-01-01T00:00:00.000Z'),
        }),
      ),
    ).toBe(false);
    expect(
      shouldUnhideFromSnapshot(
        manualHide,
        makeSnapshotStream({
          status: 'ended',
          actualStartAt: new Date('2026-09-05T00:00:00.000Z'),
          hasArchive: true,
        }),
      ),
    ).toBe(false);
  });
});

// The counter that decides whether a poll tick may push an UNFLOORED cache
// revalidation. The failure mode it exists for: viewer-count churn on any
// live stream counted as "changed", so the worker re-baked every tagged ISR
// page variant on every tick (~23k ISR writes/day vs a 200k/month quota).
describe('visible-change accounting', () => {
  const existingLive: ExistingRow = {
    id: 'row-1',
    platformVideoId: 'vid-1',
    status: 'live',
    title: 'Solo stream',
    scheduledStartAt: null,
    gameNameRaw: null,
  };

  async function apply(existing: ExistingRow[], streams: SnapshotStream[], orphaned: FakeDbOptions['orphaned'] = []) {
    const { dbi } = makeFakeDb({ existing, returning: [], orphaned });
    return applyChannelSnapshot(dbi, { channelId: 'chan-1', platform: 'youtube', streams });
  }

  it('ignores viewer-count-only churn', async () => {
    const result = await apply([existingLive], [makeSnapshotStream({ concurrentViewers: 9999 })]);
    expect(result.updated).toBe(1);
    expect(result.visibleChanges).toBe(0);
  });

  it('ignores description and thumbnail churn', async () => {
    const result = await apply(
      [existingLive],
      [makeSnapshotStream({ description: 'edited', thumbnailUrl: 'https://example.test/new.jpg' })],
    );
    expect(result.visibleChanges).toBe(0);
  });

  it('counts a title edit', async () => {
    const result = await apply([existingLive], [makeSnapshotStream({ title: 'Renamed stream' })]);
    expect(result.visibleChanges).toBe(1);
  });

  it('counts a schedule move but not an equal instant in a fresh Date', async () => {
    const at = '2026-05-03T18:00:00.000Z';
    const scheduled: ExistingRow = {
      ...existingLive,
      status: 'scheduled',
      scheduledStartAt: new Date(at),
    };
    const same = await apply(
      [scheduled],
      [makeSnapshotStream({ status: 'scheduled', scheduledStartAt: new Date(at) })],
    );
    expect(same.visibleChanges).toBe(0);
    const moved = await apply(
      [scheduled],
      [makeSnapshotStream({ status: 'scheduled', scheduledStartAt: new Date('2026-05-03T19:00:00.000Z') })],
    );
    expect(moved.visibleChanges).toBe(1);
  });

  it('counts a status transition', async () => {
    const result = await apply(
      [{ ...existingLive, status: 'scheduled' }],
      [makeSnapshotStream({ status: 'live' })],
    );
    expect(result.visibleChanges).toBe(1);
    expect(result.transitions).toBe(1);
  });

  it('counts an automatic unhide when archived evidence arrives without a status change', async () => {
    const result = await apply(
      [
        {
          ...existingLive,
          status: 'ended',
          hiddenReason: 'youtube_no_show',
        },
      ],
      [
        makeSnapshotStream({
          status: 'ended',
          actualStartAt: new Date('2026-09-05T00:00:00.000Z'),
          actualEndAt: new Date('2026-09-05T01:00:00.000Z'),
          hasArchive: true,
        }),
      ],
    );

    expect(result.visibleChanges).toBe(1);
    expect(result.transitions).toBe(0);
  });

  it('mirrors the COALESCE on category: incoming null preserves, a new value counts', async () => {
    const categorized: ExistingRow = { ...existingLive, gameNameRaw: 'Valorant' };
    const preserved = await apply([categorized], [makeSnapshotStream({ gameNameRaw: null })]);
    expect(preserved.visibleChanges).toBe(0);
    const switched = await apply([categorized], [makeSnapshotStream({ gameNameRaw: 'Minecraft' })]);
    expect(switched.visibleChanges).toBe(1);
  });

  it('counts brand-new rows', async () => {
    const result = await apply([], [makeSnapshotStream()]);
    expect(result.inserted).toBe(1);
    expect(result.visibleChanges).toBe(1);
  });

  it('counts an orphan force-end as visible', async () => {
    const result = await apply(
      [existingLive],
      [makeSnapshotStream()],
      [{ id: 'row-2', platformVideoId: 'vid-2', actualStartAt: null }],
    );
    // vid-1 matched with nothing visible; vid-2 was live in the DB, absent
    // from the snapshot, and got force-ended.
    expect(result.updated).toBe(2);
    expect(result.transitions).toBe(1);
    expect(result.visibleChanges).toBe(1);
  });
});
