/**
 * Quota-gate and per-stream-cap tests for external stream materialisation.
 *
 * The snapshot call is ~3 YouTube units and routine days already run at
 * 68–79% of the daily ceiling, so the gate has to hold in BOTH throttle modes
 * — the old 'stop'-only check let a collab-heavy evening keep spending right
 * through the 80–95% band the poll loop was already rationing.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { dbStub, quotaStub, youtubeAdapter, twitchAdapter } = vi.hoisted(() => ({
  dbStub: { execute: vi.fn() },
  quotaStub: { getQuotaSnapshot: vi.fn() },
  youtubeAdapter: { fetchChannelSnapshot: vi.fn(), resolveChannel: vi.fn() },
  twitchAdapter: { fetchChannelSnapshot: vi.fn(), resolveChannel: vi.fn() },
}));

vi.mock('./db', () => ({ db: () => dbStub }));
vi.mock('./quota', () => quotaStub);
vi.mock('./log', () => ({
  log: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
}));
vi.mock('@tsukimi/platform', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tsukimi/platform')>();
  return {
    ...actual,
    youtubeAdapter,
    twitchAdapter,
    PlatformError: class PlatformError extends Error {
      code: string;
      constructor(code: string, message?: string) {
        super(message ?? code);
        this.code = code;
      }
    },
  };
});

import {
  MAX_EXTERNALS_PER_STREAM,
  fetchAndUpsertExternalStream,
  orderPlatformSlots,
  takeExternalSlots,
} from './external-stream-fetch';

function streamerRow(over: Record<string, unknown> = {}) {
  return {
    id: 'ext-1',
    platform: 'youtube',
    platform_handle: '@kkb_yumi',
    platform_channel_id: 'UCkkbyumi000000000000000',
    channel_url: null,
    review_status: 'approved',
    display_name: 'Yumi',
    secondary_platform: null,
    secondary_handle: null,
    secondary_channel_id: null,
    ...over,
  };
}

const emptySnapshot = { channel: { avatarUrl: null }, streams: [] };

beforeEach(() => {
  vi.clearAllMocks();
});

describe('YouTube quota gate', () => {
  it.each(['live-only', 'stop'] as const)(
    'skips the snapshot call in %s mode instead of spending',
    async (mode) => {
      quotaStub.getQuotaSnapshot.mockResolvedValue({ mode });
      // 1: external_streamer row; 2: no fresh external_stream row.
      dbStub.execute.mockResolvedValueOnce([streamerRow()]).mockResolvedValueOnce([]);

      const out = await fetchAndUpsertExternalStream('ext-1', null);

      expect(out).toEqual({ status: 'skipped_quota', quotaMode: mode });
      expect(youtubeAdapter.fetchChannelSnapshot).not.toHaveBeenCalled();
    },
  );

  it('spends in normal mode', async () => {
    quotaStub.getQuotaSnapshot.mockResolvedValue({ mode: 'normal' });
    // 1: streamer row; 2: no fresh row; 3: no live rows to reconcile.
    dbStub.execute
      .mockResolvedValueOnce([streamerRow()])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    youtubeAdapter.fetchChannelSnapshot.mockResolvedValue(emptySnapshot);

    const out = await fetchAndUpsertExternalStream('ext-1', null);

    expect(out.status).toBe('skipped_no_recent_stream');
    expect(youtubeAdapter.fetchChannelSnapshot).toHaveBeenCalledTimes(1);
  });

  it('gates the handle-resolution call (channels.list) the same way', async () => {
    quotaStub.getQuotaSnapshot.mockResolvedValue({ mode: 'live-only' });
    dbStub.execute
      .mockResolvedValueOnce([streamerRow({ platform_channel_id: null })])
      .mockResolvedValueOnce([]);

    const out = await fetchAndUpsertExternalStream('ext-1', null);

    expect(out).toEqual({ status: 'skipped_quota', quotaMode: 'live-only' });
    expect(youtubeAdapter.resolveChannel).not.toHaveBeenCalled();
    // Bailed before any platform call — only the streamer row and the
    // freshness read were loaded (freshness first: a fresh row must not
    // cost a resolve either).
    expect(dbStub.execute).toHaveBeenCalledTimes(2);
  });

  it('serves a fresh existing row without consulting quota at all', async () => {
    // The zero-cost path must keep working while YouTube is throttled, or a
    // throttled day would also hide already-materialised watch pages.
    quotaStub.getQuotaSnapshot.mockResolvedValue({ mode: 'stop' });
    dbStub.execute
      .mockResolvedValueOnce([streamerRow()])
      .mockResolvedValueOnce([
        {
          id: 'es-1',
          platform_video_id: 'vid1',
          status: 'live',
          scheduled_start_at: null,
          last_polled_at: new Date().toISOString(),
        },
      ]);

    const out = await fetchAndUpsertExternalStream('ext-1', null);

    expect(out).toMatchObject({ status: 'skipped_already_fresh', externalStreamId: 'es-1' });
    expect(quotaStub.getQuotaSnapshot).not.toHaveBeenCalled();
    expect(youtubeAdapter.fetchChannelSnapshot).not.toHaveBeenCalled();
  });

  it('never gates Twitch — Helix has its own limiter and no YouTube quota', async () => {
    quotaStub.getQuotaSnapshot.mockResolvedValue({ mode: 'stop' });
    dbStub.execute
      .mockResolvedValueOnce([streamerRow({ platform: 'twitch', platform_channel_id: '12345' })])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    twitchAdapter.fetchChannelSnapshot.mockResolvedValue(emptySnapshot);

    const out = await fetchAndUpsertExternalStream('ext-1', null);

    expect(out.status).toBe('skipped_no_recent_stream');
    expect(quotaStub.getQuotaSnapshot).not.toHaveBeenCalled();
    expect(twitchAdapter.fetchChannelSnapshot).toHaveBeenCalledTimes(1);
    expect(youtubeAdapter.fetchChannelSnapshot).not.toHaveBeenCalled();
  });
});

/**
 * The SQL text of every `dbStub.execute` call, in order. The tagged-template
 * `sql` from @tsukimi/db is real; only the driver is stubbed.
 */
function executedSql(): string[] {
  const flatten = (chunk: unknown): string => {
    if (!chunk || typeof chunk !== 'object') return '';
    if ('queryChunks' in chunk) {
      return (chunk as { queryChunks: unknown[] }).queryChunks.map(flatten).join('');
    }
    if ('value' in chunk) {
      const v = (chunk as { value: unknown }).value;
      // StringChunk carries literal SQL text; Param values are bound and
      // deliberately not rendered.
      return Array.isArray(v) ? v.join('') : '';
    }
    return '';
  };
  return dbStub.execute.mock.calls.map((call) => flatten(call[0]));
}

describe('orphan live-row reconciliation', () => {
  const twitchStreamer = streamerRow({ platform: 'twitch', platform_channel_id: '12345' });
  const startedAt = new Date('2026-09-01T10:02:11Z');
  const vodLive = {
    platformVideoId: '2862312526',
    title: 'live',
    description: null,
    status: 'live' as const,
    scheduledStartAt: null,
    actualStartAt: startedAt,
    actualEndAt: null,
    thumbnailUrl: null,
    concurrentViewers: 10,
    isMembersOnly: false,
    hasArchive: true,
    gameNameRaw: null,
  };

  it('expires a stale live row that is the same broadcast under its ephemeral stream-id', async () => {
    // Twitch keyed the broadcast by helix/streams.id before the archive
    // existed; this snapshot reports the same broadcast under the VOD-id.
    // The old row must not linger as a second `live` tile for this talent.
    dbStub.execute
      .mockResolvedValueOnce([twitchStreamer])
      // Fresh row is live but polled long ago → re-snapshot.
      .mockResolvedValueOnce([
        {
          id: 'es-stale',
          platform_video_id: '316396940658',
          status: 'live',
          scheduled_start_at: null,
          last_polled_at: new Date(Date.now() - 3600_000).toISOString(),
        },
      ])
      // Orphan scan: the stale stream-id row.
      .mockResolvedValueOnce([
        { id: 'es-stale', platform_video_id: '316396940658', actual_start_at: startedAt.toISOString() },
      ])
      // Orphan UPDATE.
      .mockResolvedValueOnce([])
      // Upsert of the VOD-id row.
      .mockResolvedValueOnce([{ id: 'es-vod', created: true }]);
    twitchAdapter.fetchChannelSnapshot.mockResolvedValue({
      channel: { avatarUrl: null },
      streams: [vodLive],
    });

    const out = await fetchAndUpsertExternalStream('ext-1', null);

    expect(out).toMatchObject({ status: 'created', externalStreamId: 'es-vod' });
    const orphanUpdate = executedSql().find((s) => s.includes("status         = 'ended'"));
    expect(orphanUpdate).toBeDefined();
    // Same start anchor → pure duplicate → expire it now, not just end it.
    expect(orphanUpdate).toContain('LEAST(expires_at, now())');
  });

  it('expires a Twitch broadcast with no available archive, regardless of ID shape', async () => {
    dbStub.execute
      .mockResolvedValueOnce([twitchStreamer])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: 'es-old',
          platform_video_id: '316000000000',
          actual_start_at: new Date('2026-08-30T10:00:00Z').toISOString(),
        },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'es-vod', created: true }]);
    twitchAdapter.fetchChannelSnapshot.mockResolvedValue({
      channel: { avatarUrl: null },
      streams: [vodLive],
    });

    await fetchAndUpsertExternalStream('ext-1', null);

    const orphanUpdate = executedSql().find((s) => s.includes("status         = 'ended'"));
    expect(orphanUpdate).toBeDefined();
    expect(orphanUpdate).toContain('LEAST(expires_at, now())');
  });

  it('keeps the playable archive when a live VOD becomes ended', async () => {
    dbStub.execute
      .mockResolvedValueOnce([twitchStreamer])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'es-vod', platform_video_id: vodLive.platformVideoId,
        actual_start_at: startedAt.toISOString() }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'es-vod', created: false }]);
    twitchAdapter.fetchChannelSnapshot.mockResolvedValue({
      channel: { avatarUrl: null },
      streams: [{ ...vodLive, status: 'ended', actualStartAt: new Date(), actualEndAt: new Date() }],
    });
    await fetchAndUpsertExternalStream('ext-1', null);
    const update = executedSql().find((s) => s.includes("status         = 'ended'"));
    expect(update).toBeDefined();
    expect(update).not.toContain('LEAST(expires_at, now())');
  });

  it('does not expire a broadcast on an upstream failure', async () => {
    dbStub.execute.mockResolvedValueOnce([twitchStreamer]).mockResolvedValueOnce([]);
    twitchAdapter.fetchChannelSnapshot.mockRejectedValueOnce(new Error('HTTP 403'));
    expect(await fetchAndUpsertExternalStream('ext-1', null)).toMatchObject({ status: 'error' });
    expect(executedSql().some((s) => s.includes('UPDATE'))).toBe(false);
  });

  it('materializes a live broadcast without a VOD and repairs its channel handle', async () => {
    dbStub.execute
      .mockResolvedValueOnce([{ ...twitchStreamer, platform_handle: null }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]) // verified handle update
      .mockResolvedValueOnce([]) // orphan scan
      .mockResolvedValueOnce([{ id: 'live-page', created: true }]);
    twitchAdapter.fetchChannelSnapshot.mockResolvedValue({
      channel: { avatarUrl: null, handle: 'broadcaster' },
      streams: [{ ...vodLive, platformVideoId: 'broadcast-id', hasArchive: false }],
    });
    expect(await fetchAndUpsertExternalStream('ext-1', null)).toMatchObject({
      status: 'created', platformVideoId: 'broadcast-id',
    });
    expect(executedSql().some((s) => s.includes('platform_handle = COALESCE'))).toBe(true);
    expect(executedSql().some((s) => s.includes(
      'detected_via_stream_id = COALESCE(external_stream.detected_via_stream_id, EXCLUDED.detected_via_stream_id)',
    ))).toBe(true);
  });

  it('leaves a live row alone when the snapshot still reports it live', async () => {
    dbStub.execute
      .mockResolvedValueOnce([twitchStreamer])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: 'es-vod', platform_video_id: '2862312526', actual_start_at: startedAt.toISOString() },
      ])
      .mockResolvedValueOnce([{ id: 'es-vod', created: false }]);
    twitchAdapter.fetchChannelSnapshot.mockResolvedValue({
      channel: { avatarUrl: null },
      streams: [vodLive],
    });

    const out = await fetchAndUpsertExternalStream('ext-1', null);

    expect(out).toMatchObject({ status: 'updated', externalStreamId: 'es-vod' });
    expect(executedSql().some((s) => s.includes("status         = 'ended'"))).toBe(false);
  });

  it('ends live rows when the snapshot reports nothing live at all', async () => {
    dbStub.execute
      .mockResolvedValueOnce([twitchStreamer])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: 'es-old', platform_video_id: '316000000000', actual_start_at: null },
      ])
      .mockResolvedValueOnce([]);
    twitchAdapter.fetchChannelSnapshot.mockResolvedValue(emptySnapshot);

    const out = await fetchAndUpsertExternalStream('ext-1', null);

    expect(out.status).toBe('skipped_no_recent_stream');
    expect(executedSql().some((s) => s.includes("status         = 'ended'"))).toBe(true);
  });
});

/** Bound parameter values of the i-th `dbStub.execute` call, in order. */
function boundValues(i: number): unknown[] {
  const out: unknown[] = [];
  const walk = (chunk: unknown): void => {
    // The tagged template keeps primitives raw until the query is built.
    if (chunk === null || typeof chunk !== 'object') {
      out.push(chunk);
      return;
    }
    if ('queryChunks' in chunk) {
      (chunk as { queryChunks: unknown[] }).queryChunks.forEach(walk);
      return;
    }
    if ('value' in chunk) {
      const v = (chunk as { value: unknown }).value;
      if (!Array.isArray(v)) out.push(v);
    }
  };
  walk(dbStub.execute.mock.calls[i]?.[0]);
  return out;
}

describe('secondary platform slot', () => {
  // YouTube-primary VTuber who was live only on Twitch (柊ツルギ, 2026-09-10):
  // the single-slot fetch looked at YouTube, found nothing, and the chip fell
  // back to an off-site YouTube link while she had 7k viewers on Twitch.
  const dual = streamerRow({
    platform_handle: 'HiiragiTsurugi',
    secondary_platform: 'twitch',
    secondary_handle: 'hiiragitsurugi',
    secondary_channel_id: '952340772',
  });
  const base = {
    title: 'live',
    description: null,
    scheduledStartAt: null,
    actualEndAt: null,
    thumbnailUrl: null,
    concurrentViewers: 10,
    isMembersOnly: false,
    hasArchive: true,
    gameNameRaw: null,
  };
  const twitchLive = {
    ...base,
    platformVideoId: '316437896946',
    status: 'live' as const,
    actualStartAt: new Date('2026-09-10T11:27:19Z'),
  };
  const youtubeLive = {
    ...base,
    platformVideoId: 'yt-live-1',
    status: 'live' as const,
    actualStartAt: new Date('2026-09-10T11:30:00Z'),
  };

  it('orders slots Twitch-first regardless of which slot is primary', () => {
    const ytPrimary = {
      platform: 'youtube',
      platform_handle: 'a',
      platform_channel_id: null,
      secondary_platform: 'twitch',
      secondary_handle: 'b',
      secondary_channel_id: null,
    };
    expect(orderPlatformSlots(ytPrimary).map((s) => s.slot)).toEqual(['secondary', 'primary']);
    expect(
      orderPlatformSlots({
        ...ytPrimary,
        platform: 'twitch',
        secondary_platform: 'youtube',
      }).map((s) => s.slot),
    ).toEqual(['primary', 'secondary']);
    // An empty secondary slot is not a slot; a same-platform one is ignored.
    expect(orderPlatformSlots({ ...ytPrimary, secondary_handle: null })).toHaveLength(1);
    expect(orderPlatformSlots({ ...ytPrimary, secondary_platform: 'youtube' })).toHaveLength(1);
  });

  it('checks Twitch first and never calls YouTube when the talent is live there', async () => {
    quotaStub.getQuotaSnapshot.mockResolvedValue({ mode: 'normal' });
    dbStub.execute
      .mockResolvedValueOnce([dual])
      .mockResolvedValueOnce([]) // no fresh row
      .mockResolvedValueOnce([]) // Twitch login repair (secondary slot)
      .mockResolvedValueOnce([]) // orphan scan (twitch)
      .mockResolvedValueOnce([{ id: 'es-tw', created: true }]);
    twitchAdapter.fetchChannelSnapshot.mockResolvedValue({
      channel: { avatarUrl: null, handle: 'hiiragitsurugi' },
      streams: [twitchLive],
    });

    const out = await fetchAndUpsertExternalStream('ext-1', 'host-1');

    expect(out).toMatchObject({ status: 'created', platformVideoId: '316437896946' });
    expect(twitchAdapter.fetchChannelSnapshot).toHaveBeenCalledWith(
      '952340772',
      expect.anything(),
      expect.anything(),
    );
    expect(youtubeAdapter.fetchChannelSnapshot).not.toHaveBeenCalled();
    expect(quotaStub.getQuotaSnapshot).not.toHaveBeenCalled();
    // The login repair targets the secondary slot — the YouTube handle in
    // platform_handle is left alone.
    const repair = executedSql().find((q) => q.includes('= COALESCE('));
    expect(repair).toContain('secondary_handle = COALESCE');
    expect(repair).not.toContain('platform_handle = COALESCE');
    // The page row is keyed by the platform that reported the broadcast.
    expect(boundValues(4)).toContain('twitch');
  });

  it('falls through to the YouTube slot when Twitch shows nothing', async () => {
    quotaStub.getQuotaSnapshot.mockResolvedValue({ mode: 'normal' });
    dbStub.execute
      .mockResolvedValueOnce([dual])
      .mockResolvedValueOnce([]) // no fresh row
      .mockResolvedValueOnce([]) // orphan scan (twitch)
      .mockResolvedValueOnce([]) // orphan scan (youtube)
      .mockResolvedValueOnce([{ id: 'es-yt', created: true }]);
    twitchAdapter.fetchChannelSnapshot.mockResolvedValue(emptySnapshot);
    youtubeAdapter.fetchChannelSnapshot.mockResolvedValue({
      channel: { avatarUrl: null },
      streams: [youtubeLive],
    });

    const out = await fetchAndUpsertExternalStream('ext-1', null);

    expect(out).toMatchObject({ status: 'created', platformVideoId: 'yt-live-1' });
    expect(twitchAdapter.fetchChannelSnapshot).toHaveBeenCalledTimes(1);
    expect(youtubeAdapter.fetchChannelSnapshot).toHaveBeenCalledTimes(1);
    expect(boundValues(4)).toContain('youtube');
  });

  it('reports the quota block when the YouTube slot is the one left unchecked', async () => {
    quotaStub.getQuotaSnapshot.mockResolvedValue({ mode: 'live-only' });
    dbStub.execute
      .mockResolvedValueOnce([dual])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]); // orphan scan (twitch)
    twitchAdapter.fetchChannelSnapshot.mockResolvedValue(emptySnapshot);

    const out = await fetchAndUpsertExternalStream('ext-1', null);

    expect(out).toEqual({ status: 'skipped_quota', quotaMode: 'live-only' });
    expect(twitchAdapter.fetchChannelSnapshot).toHaveBeenCalledTimes(1);
    expect(youtubeAdapter.fetchChannelSnapshot).not.toHaveBeenCalled();
  });

  it('a failing slot does not hide the other slot', async () => {
    quotaStub.getQuotaSnapshot.mockResolvedValue({ mode: 'normal' });
    dbStub.execute
      .mockResolvedValueOnce([dual])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]) // orphan scan (youtube)
      .mockResolvedValueOnce([{ id: 'es-yt', created: true }]);
    twitchAdapter.fetchChannelSnapshot.mockRejectedValueOnce(new Error('HTTP 503'));
    youtubeAdapter.fetchChannelSnapshot.mockResolvedValue({
      channel: { avatarUrl: null },
      streams: [youtubeLive],
    });

    const out = await fetchAndUpsertExternalStream('ext-1', null);

    expect(out).toMatchObject({ status: 'created', platformVideoId: 'yt-live-1' });
  });

  it('resolves a secondary login into secondary_channel_id, never the primary column', async () => {
    quotaStub.getQuotaSnapshot.mockResolvedValue({ mode: 'normal' });
    dbStub.execute
      .mockResolvedValueOnce([{ ...dual, secondary_channel_id: null }])
      .mockResolvedValueOnce([]) // no fresh row
      .mockResolvedValueOnce([]) // persist resolved id
      .mockResolvedValueOnce([]) // orphan scan (twitch)
      .mockResolvedValueOnce([]); // orphan scan (youtube)
    twitchAdapter.resolveChannel.mockResolvedValue({ platformChannelId: '952340772' });
    twitchAdapter.fetchChannelSnapshot.mockResolvedValue(emptySnapshot);
    youtubeAdapter.fetchChannelSnapshot.mockResolvedValue(emptySnapshot);

    const out = await fetchAndUpsertExternalStream('ext-1', null);

    expect(out.status).toBe('skipped_no_recent_stream');
    expect(twitchAdapter.resolveChannel).toHaveBeenCalledWith('hiiragitsurugi');
    const persist = executedSql().find((q) => q.includes('IS NULL\n'));
    expect(persist).toContain('SET secondary_channel_id =');
    expect(executedSql().some((q) => q.includes('SET platform_channel_id ='))).toBe(false);
    expect(twitchAdapter.fetchChannelSnapshot).toHaveBeenCalledWith(
      '952340772',
      expect.anything(),
      expect.anything(),
    );
  });
});

describe('takeExternalSlots', () => {
  it('dedupes and caps in candidate order, recording what it took', () => {
    const taken = new Set<string>();
    expect(takeExternalSlots(['a', 'b', 'a', 'c'], taken, 2)).toEqual({
      ids: ['a', 'b'],
      dropped: 1,
    });
    expect([...taken]).toEqual(['a', 'b']);
  });

  it('shares one budget across the URL pass and the LLM pass of a stream', () => {
    const taken = new Set<string>();
    takeExternalSlots(['a', 'b'], taken, 3);
    // 'b' was already fired by the first pass — not a drop, just a dedupe.
    expect(takeExternalSlots(['b', 'c', 'd'], taken, 3)).toEqual({ ids: ['c'], dropped: 1 });
    expect([...taken]).toEqual(['a', 'b', 'c']);
  });

  it('counts a repeated overflow candidate once', () => {
    const taken = new Set<string>(['a']);
    expect(takeExternalSlots(['b', 'b', 'c'], taken, 1)).toEqual({ ids: [], dropped: 2 });
  });

  it('defaults to MAX_EXTERNALS_PER_STREAM', () => {
    const ids = Array.from({ length: MAX_EXTERNALS_PER_STREAM + 5 }, (_, i) => `e${i}`);
    const claim = takeExternalSlots(ids, new Set());
    expect(claim.ids).toHaveLength(MAX_EXTERNALS_PER_STREAM);
    expect(claim.dropped).toBe(5);
    expect(MAX_EXTERNALS_PER_STREAM).toBe(8);
  });
});

describe('refreshEnded staleness', () => {
  const endedRow = {
    id: 'es-old',
    platform_video_id: 'vod-yesterday',
    status: 'ended',
    scheduled_start_at: null,
    last_polled_at: new Date().toISOString(),
  };

  it('treats an unexpired ended row as fresh by default (classify-time call)', async () => {
    quotaStub.getQuotaSnapshot.mockResolvedValue({ mode: 'normal' });
    dbStub.execute.mockResolvedValueOnce([streamerRow()]).mockResolvedValueOnce([endedRow]);

    const out = await fetchAndUpsertExternalStream('ext-1', null);

    expect(out).toMatchObject({ status: 'skipped_already_fresh', externalStreamId: 'es-old' });
    expect(youtubeAdapter.fetchChannelSnapshot).not.toHaveBeenCalled();
  });

  it('re-resolves past an ended row when the refresh sweep asks', async () => {
    quotaStub.getQuotaSnapshot.mockResolvedValue({ mode: 'normal' });
    // 1: streamer row; 2: ended fresh row; 3: no live rows to reconcile.
    dbStub.execute
      .mockResolvedValueOnce([streamerRow()])
      .mockResolvedValueOnce([endedRow])
      .mockResolvedValueOnce([]);
    youtubeAdapter.fetchChannelSnapshot.mockResolvedValue(emptySnapshot);

    const out = await fetchAndUpsertExternalStream('ext-1', 'host-1', { refreshEnded: true });

    expect(out.status).toBe('skipped_no_recent_stream');
    expect(youtubeAdapter.fetchChannelSnapshot).toHaveBeenCalledTimes(1);
  });

  it('still respects the quota gate when refreshing past an ended row', async () => {
    quotaStub.getQuotaSnapshot.mockResolvedValue({ mode: 'live-only' });
    dbStub.execute.mockResolvedValueOnce([streamerRow()]).mockResolvedValueOnce([endedRow]);

    const out = await fetchAndUpsertExternalStream('ext-1', 'host-1', { refreshEnded: true });

    expect(out).toEqual({ status: 'skipped_quota', quotaMode: 'live-only' });
    expect(youtubeAdapter.fetchChannelSnapshot).not.toHaveBeenCalled();
  });
});
