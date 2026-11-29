import { beforeEach, describe, expect, it, vi } from 'vitest';

const io = vi.hoisted(() => ({
  queries: [] as { text: string; params: unknown[] }[],
  rows: [] as unknown[][],
}));
vi.mock('@/lib/cached-query', () => ({ cachedQuery: (cb: unknown) => cb }));
vi.mock('@/lib/db/build-time', () => ({ skipBuildTimeQuery: () => false }));
vi.mock('@/lib/subtitles/queries', () => ({
  getSubtitleKeySets: async () => ({ tracks: ['youtube:video'], jobs: [] }),
}));
vi.mock('@tsukimi/db', async () => {
  const original = await vi.importActual<typeof import('@tsukimi/db')>('@tsukimi/db');
  const { drizzle } = await import('drizzle-orm/pg-proxy');
  // Real Drizzle SQL compilation and row decoding, with no PostgreSQL socket.
  const database = drizzle(async (text, params) => {
    io.queries.push({ text, params });
    return { rows: io.rows };
  });
  return { ...original, getDb: () => database };
});
import { listUpcomingStreams, listRecentStreams } from './queries';
import { streamSelect } from './card-projection';
import { readFeedCursor, writeFeedCursor } from './feed-cursor';

const ID = '12345678-1234-1234-1234-123456789abc';
const AT = '2026-09-05 12:30:00.123456+00';
beforeEach(() => { io.queries.length = 0; io.rows = []; });

function fixture(field: 'scheduledStartAt' | 'actualEndAt') {
  const row: Record<string, unknown> = {
    id: ID, platform: 'youtube', platformVideoId: 'video', title: 'stream',
    status: field === 'scheduledStartAt' ? 'scheduled' : 'ended',
    channelId: ID, channelSlug: 'channel', channelDisplayName: 'Channel',
    [field]: AT,
  };
  io.rows = [Object.keys(streamSelect).map((key) => row[key] ?? null)];
}

describe('feed cursor SQL and row contract', () => {
  it.each(['upcoming', 'recent'] as const)('uses matching tuple order and exact bound for %s', async (kind) => {
    const query = kind === 'upcoming' ? listUpcomingStreams : listRecentStreams;
    await query({ cursor: { at: AT, id: ID }, withCursor: true, limit: 61,
      platformFilter: 'youtube', branchFilter: 'JP' });
    expect(io.queries).toHaveLength(1);
    const { text, params } = io.queries[0]!;
    const column = kind === 'upcoming' ? 'scheduled_start_at' : 'actual_end_at';
    const comparison = kind === 'upcoming' ? '>' : '<';
    const direction = kind === 'upcoming' ? 'asc' : 'desc';
    expect(text).toContain(`("stream"."${column}", "stream"."id") ${comparison}`);
    expect(text).toContain(`order by "stream"."${column}" ${direction}, "stream"."id" ${direction}`);
    expect(text).toContain('::timestamptz');
    expect(text).toContain('::uuid');
    expect(text).toContain('"channel"."review_status"');
    expect(text).toContain('"stream"."is_hidden"');
    expect(params).toEqual(expect.arrayContaining([AT, ID, 'youtube', 'JP', 61]));
    expect(text).not.toContain(AT); // Values are bound, not interpolated SQL.
  });

  it.each(['scheduledStartAt', 'actualEndAt'] as const)('preserves precise %s through SQL decoding, subtitle flags and cache JSON', async (field) => {
    fixture(field);
    const query = field === 'scheduledStartAt' ? listUpcomingStreams : listRecentStreams;
    const rows = await query({ withCursor: true });
    expect(rows[0]?.[field]).toBeInstanceOf(Date);
    expect(rows[0]?.hasSubtitles).toBe(true);
    expect(rows[0]?.cursorAt).toBe(AT);
    const cached = JSON.parse(JSON.stringify(rows)) as typeof rows;
    const cursor = readFeedCursor(writeFeedCursor(cached[0]!.cursorAt!, cached[0]!.id));
    expect(cursor).toEqual({ at: '2026-09-05T12:30:00.123456+00:00', id: ID });
  });

  it('keeps existing Date-based callers and leaves cursor metadata out unless requested', async () => {
    fixture('actualEndAt');
    const before = new Date('2026-09-05T12:00:00Z');
    const rows = await listRecentStreams({ before, limit: 24 });
    expect(rows[0]).not.toHaveProperty('cursorAt');
    expect(rows[0]?.actualEndAt).toBeInstanceOf(Date);
    expect(io.queries[0]?.params).toContain(before.toISOString());
    expect(io.queries[0]?.params).toContain(24);
  });

  it('keeps legacy timestamp-only cursors without a UUID bound', async () => {
    await listUpcomingStreams({ cursor: { at: AT }, limit: 61 });
    expect(io.queries[0]?.params).toContain(AT);
    expect(io.queries[0]?.text).not.toContain('::uuid');
  });
});
