/** Opt-in local PostgreSQL checks; temporary tables disappear with the connection. */
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { parseArchiveFilters } from '@/lib/streams/archive-filters';

const state = vi.hoisted(() => ({ db: null as PostgresJsDatabase | null }));
vi.mock('@tsukimi/db', async (original) => ({
  ...await original<typeof import('@tsukimi/db')>(), getDb: () => state.db!,
}));
vi.mock('@/lib/cached-query', () => ({ cachedQuery: (fn: unknown) => fn }));
vi.mock('@/lib/db/build-time', () => ({ skipBuildTimeQuery: () => false }));
import { getSubtitleArchive, getSubtitleQueue, getSubtitleStats, SUBTITLE_PAGE_SIZE, SUBTITLE_QUEUE_LIMIT } from './catalog';

const url = process.env.SUBTITLE_TEST_DATABASE_URL;
const filters = parseArchiveFilters({}, { facets: ['time', 'member', 'dur', 'sort'], timeBasis: 'ended', pager: 'pages' });
describe.skipIf(!url)('subtitle catalog on local PostgreSQL', () => {
  let client: ReturnType<typeof postgres>;
  beforeAll(async () => {
    if (!url || !['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) {
      throw new Error('SUBTITLE_TEST_DATABASE_URL must be a provisioned local database');
    }
    client = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
    state.db = drizzle(client);
    // A dedicated connection and TEMP tables isolate this suite from preview data.
    for (const table of ['channel', 'stream', 'stream_classification', 'subtitle_track', 'subtitle_job_status']) {
      await client.unsafe(`create temporary table ${table} (like public.${table} including defaults)`);
    }
    await client`insert into channel (slug, display_name, primary_platform, review_status)
      values ('test-visible', 'Test member', 'youtube', 'approved'), ('test-pending', 'Hidden member', 'youtube', 'pending')`;
    await client`insert into stream (channel_id, platform, platform_video_id, title, status, actual_start_at, actual_end_at, topic_slug)
      select c.id, 'youtube', 'track-' || n, 'Test stream ' || n, 'ended',
        now() - interval '3 hours', now() - interval '1 hour', 'chat'
      from channel c cross join generate_series(1, 30) n where c.slug = 'test-visible'`;
    await client`insert into subtitle_track (platform, platform_video_id, source_lang, target_lang, model, cues, updated_at)
      select 'youtube', platform_video_id, 'ja', 'zh-Hant', 'test',
        jsonb_build_array(jsonb_build_object('s', 0, 'e', 1000, 'ja', repeat('sample', 10000), 'zh', repeat('字幕', 10000))),
        now() - (substring(platform_video_id from 7)::int * interval '1 minute') from stream`;
    // A second language must update ordering without duplicating a card/count.
    await client`insert into subtitle_track (platform, platform_video_id, source_lang, target_lang, model, cues)
      values ('youtube', 'track-30', 'ja', 'en', 'test', '[]')`;
    await client`update stream set is_hidden = true where platform_video_id = 'track-1'`;
    await client`update stream set has_archive = false where platform_video_id = 'track-2'`;
    await client`update stream set channel_id = (select id from channel where slug = 'test-pending') where platform_video_id = 'track-3'`;
    await client`insert into stream_classification (stream_id, stream_type, confidence, model, raw_json)
      select id, 'gameplay', 1, 'test', '{}' from stream where platform_video_id = 'track-4'`;
    await client`insert into stream (channel_id, platform, platform_video_id, title, status, actual_start_at, actual_end_at)
      select id, 'youtube', 'job-' || n, 'Queued stream ' || n, 'ended', now() - interval '3 hours', now() - n * interval '1 minute'
      from channel cross join generate_series(1, 16) n where slug = 'test-visible'`;
    await client`insert into subtitle_job_status (platform, platform_video_id, stage, pct, updated_at)
      select 'youtube', platform_video_id, 'queued', null, now() from stream`;
    await client`update subtitle_job_status set stage = 'translating', pct = 60 where platform_video_id = 'job-16'`;
    await client`update subtitle_job_status set updated_at = now() - interval '3 days' where platform_video_id = 'job-15'`;
    await client`update stream set is_hidden = true where platform_video_id = 'job-14'`;
  });
  afterAll(async () => { await client?.end(); });

  it('returns one metadata card per visible archive, ordered by latest publication', async () => {
    const result = await getSubtitleArchive(filters, 'all');
    expect(result.total).toBe(27);
    expect(result.rows).toHaveLength(SUBTITLE_PAGE_SIZE);
    expect(result.rows[0]?.platformVideoId).toBe('track-30');
    expect(new Set(result.rows.map((r) => r.id)).size).toBe(SUBTITLE_PAGE_SIZE);
    const bytes = Buffer.byteLength(JSON.stringify(result));
    expect(bytes).toBeLessThan(24 * 1000);
    expect(JSON.stringify(result)).not.toContain('cues');
    console.info(`Subtitle archive fixture: ${bytes} bytes / ${result.rows.length} cards`);
  });
  it('clamps out-of-range pages and applies classification before stale topic slugs', async () => {
    const last = await getSubtitleArchive({ ...filters, page: 999999 }, 'all');
    expect(last.page).toBe(2);
    expect(last.rows).toHaveLength(3);
    const other = await getSubtitleArchive(filters, 'other');
    expect(other.total).toBe(1);
    expect(other.rows[0]?.platformVideoId).toBe('track-4');
    const stats = await getSubtitleStats();
    expect(stats).toMatchObject({ members: 1, recent: 27, hours: 54, chat: 26, other: 1 });
  });
  it('caps job metadata, excludes published/hidden/expired jobs and prioritizes active work', async () => {
    const queue = await getSubtitleQueue();
    expect(queue.total).toBe(14);
    expect(queue.items).toHaveLength(SUBTITLE_QUEUE_LIMIT);
    expect(queue.items[0]?.videoId).toBe('job-16');
    expect(queue.items.every((j) => j.videoId.startsWith('job-'))).toBe(true);
    const bytes = Buffer.byteLength(JSON.stringify(queue));
    expect(bytes).toBeLessThan(12 * 500);
    console.info(`Subtitle queue fixture: ${bytes} bytes / ${queue.items.length} jobs`);
  });
});
