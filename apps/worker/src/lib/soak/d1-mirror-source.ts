/**
 * d1-soak mirror source: a bounded, read-only export of staging D1, read once
 * at soak start. Every YouTube link with its channel's stored profile; per
 * link up to ten stored YouTube streams: live, then scheduled, then the newest
 * ended (the adapter reads ten uploads); and every stored live or scheduled
 * YouTube stream with no per-link cap, hidden or not, linked or not, because
 * status frames and the stale-scheduled repair ask for those by id and would
 * read a missing one as gone. Rows hidden as upstream_gone are left out of
 * both, as YouTube leaves them out: answering them would let the strict apply
 * unhide them, and neither the status probe nor the repair asks for them.
 * The mirror answers only stored provider times, and the adapter reads a video
 * as ended only when it has an end, so an ended row with no stored end is left
 * out of the per-link pages: answered, it would come back live, scheduled or
 * not at all. An ended row with an end and no start is kept (read back as ended
 * with no start, evidence 0, so the strict apply keeps the stored row).
 * Reads are paged so no response nears the transport's 4 MiB limit.
 */
import type { AnyD1Database } from 'drizzle-orm/d1';
import { withD1YouTubeCommit } from '@tsukimi/db/d1';
import type { MirrorChannel, MirrorSource, MirrorStream, MirrorUnended } from './provider-router';

type Binding = Pick<AnyD1Database, 'prepare' | 'batch'>;
const MAX_LINKS = 2000;
const LINKS_PER_PAGE = 10;
const MAX_UNENDED = 10_000;
const UNENDED_PER_PAGE = 100;
const READ_MS = 10_000;
// YouTube no longer lists or returns a stream hidden as upstream_gone.
const PRESENT = "NOT (s.is_hidden=1 AND s.hidden_reason IS 'upstream_gone')";
// Only an ended row with a stored end reads back as ended.
const ENDED_WITH_END = "NOT (s.status='ended' AND s.actual_end_at IS NULL)";

const text = (value: unknown): value is string => typeof value === 'string';
const nullableText = (value: unknown): value is string | null => value === null || typeof value === 'string';
function rows(result: unknown, max: number): Record<string, unknown>[] {
  const value = result as { success?: boolean; results?: unknown } | undefined;
  if (!value?.success || !Array.isArray(value.results) || value.results.length > max) throw new Error('d1-soak mirror: unknown read result');
  return value.results as Record<string, unknown>[];
}

export function createD1SoakMirrorSource(binding: Binding) {
  return {
    async read(signal?: AbortSignal): Promise<MirrorSource> {
      const links = rows(await withD1YouTubeCommit(READ_MS, () => binding.prepare(`SELECT l.platform_channel_id,c.display_name,c.description,c.avatar_url,c.banner_url
        FROM public__channel_platform_link l JOIN public__channel c ON c.id=l.channel_id
        WHERE l.platform='youtube' ORDER BY l.platform_channel_id LIMIT ?`).bind(MAX_LINKS + 1).all(), signal), MAX_LINKS + 1);
      if (links.length > MAX_LINKS) throw new Error('d1-soak mirror: more than 2,000 YouTube links');
      const channels: MirrorChannel[] = links.map(row => {
        if (!text(row.platform_channel_id) || !text(row.display_name) || !nullableText(row.description) || !nullableText(row.avatar_url) || !nullableText(row.banner_url)) throw new Error('d1-soak mirror: invalid link row');
        return { platformChannelId: row.platform_channel_id, title: row.display_name, description: row.description, avatarUrl: row.avatar_url, bannerUrl: row.banner_url };
      });
      const streams: MirrorStream[] = [];
      for (let start = 0; start < channels.length; start += LINKS_PER_PAGE) {
        const page = channels.slice(start, start + LINKS_PER_PAGE).map(c => c.platformChannelId);
        const found = rows(await withD1YouTubeCommit(READ_MS, () => binding.prepare(`SELECT platform_channel_id,platform_video_id,title,description,status,
            scheduled_start_at,actual_start_at,actual_end_at,concurrent_viewers,thumbnail_url FROM (
          SELECT l.platform_channel_id,s.platform_video_id,s.title,s.description,s.status,s.scheduled_start_at,s.actual_start_at,s.actual_end_at,
            s.concurrent_viewers,s.thumbnail_url,row_number() OVER(PARTITION BY l.id ORDER BY CASE s.status WHEN 'live' THEN 0 WHEN 'scheduled' THEN 1 ELSE 2 END,
              coalesce(s.actual_end_at,s.actual_start_at,s.scheduled_start_at,s.created_at) DESC,s.platform_video_id) AS n
          FROM public__channel_platform_link l JOIN public__stream s ON s.channel_id=l.channel_id AND s.platform='youtube'
          WHERE l.platform='youtube' AND l.platform_channel_id IN (SELECT value FROM json_each(?)) AND ${PRESENT} AND ${ENDED_WITH_END}
        ) WHERE n<=10 ORDER BY platform_channel_id,n`).bind(JSON.stringify(page)).all(), signal), page.length * 10);
        for (const row of found) {
          if (!text(row.platform_channel_id)) throw new Error('d1-soak mirror: invalid stream row');
          streams.push({ ...stream(row, ['live', 'scheduled', 'ended']), platformChannelId: row.platform_channel_id });
        }
      }
      // Keyset pages by video id; the owner is the channel's first YouTube link, as in the per-link pages.
      const unended: MirrorUnended[] = [];
      for (let after = '';;) {
        const page = rows(await withD1YouTubeCommit(READ_MS, () => binding.prepare(`SELECT (SELECT min(l.platform_channel_id) FROM public__channel_platform_link l
            WHERE l.channel_id=s.channel_id AND l.platform='youtube') AS platform_channel_id,s.platform_video_id,s.title,s.description,s.status,
          s.scheduled_start_at,s.actual_start_at,s.actual_end_at,s.concurrent_viewers,s.thumbnail_url FROM public__stream s
          WHERE s.platform='youtube' AND s.status IN ('live','scheduled') AND ${PRESENT} AND s.platform_video_id>? ORDER BY s.platform_video_id LIMIT ?`)
          .bind(after, UNENDED_PER_PAGE).all(), signal), UNENDED_PER_PAGE);
        for (const row of page) {
          if (!nullableText(row.platform_channel_id)) throw new Error('d1-soak mirror: invalid stream row');
          unended.push({ ...stream(row, ['live', 'scheduled']), platformChannelId: row.platform_channel_id });
        }
        if (unended.length > MAX_UNENDED) throw new Error('d1-soak mirror: more than 10,000 live or scheduled YouTube streams');
        if (page.length < UNENDED_PER_PAGE) break;
        after = unended.at(-1)!.platformVideoId;
      }
      return { channels, streams, unended };
    },
  };
}

function stream(row: Record<string, unknown>, statuses: readonly string[]): Omit<MirrorStream, 'platformChannelId'> {
  if (!text(row.platform_video_id) || !text(row.title) || !nullableText(row.description) || !statuses.includes(row.status as string)
    || !nullableText(row.scheduled_start_at) || !nullableText(row.actual_start_at) || !nullableText(row.actual_end_at)
    || !(row.concurrent_viewers === null || Number.isSafeInteger(row.concurrent_viewers)) || !nullableText(row.thumbnail_url)) {
    throw new Error('d1-soak mirror: invalid stream row');
  }
  return { platformVideoId: row.platform_video_id, title: row.title, description: row.description, status: row.status as MirrorStream['status'],
    scheduledStartAt: row.scheduled_start_at, actualStartAt: row.actual_start_at, actualEndAt: row.actual_end_at,
    concurrentViewers: row.concurrent_viewers as number | null, thumbnailUrl: row.thumbnail_url };
}
