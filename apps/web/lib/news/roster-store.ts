import { and, channel, eq, getDb, isNotNull, or, sql, stream, visibleStreamWhere } from '@tsukimi/db';
import { createNativePublicRead, nativeVisibleStreamWhere, type PublicReadBinding } from '@/lib/db/d1-public-read';
import { getNativeWebStore } from '@/lib/db/native-web-context';
import { ITEM_LIMIT } from './read';
import type { LinkWant, StreamCandidate } from './stream-links';

/** A roster channel's calendar fields, as stored. */
export interface RosterRow {
  id: string;
  slug: string;
  displayName: string;
  avatarUrl: string | null;
  accentColor: string | null;
  birthday: string | null;
  debutDate: string | null;
  aliases: string[] | null;
}

export interface NewsRosterStore {
  /** Members with a birthday or debut date (≤ 80 rows). */
  calendar(): Promise<RosterRow[]>;
  /** Streams for each (channel, window) want, ≤ 200 rows. */
  streams(wants: LinkWant[]): Promise<StreamCandidate[]>;
  /** Which of these `platform:videoId` refs we store and show, with each stream's channel slug; one per feed item at most. */
  storedRefs(refs: string[]): Promise<{ ref: string; slug: string }[]>;
}

const ANCHOR = 'coalesce(s.actual_start_at,s.scheduled_start_at,s.created_at)';

export function createD1NewsRosterStore(binding: PublicReadBinding): NewsRosterStore {
  const read = createNativePublicRead(binding);
  const visible = nativeVisibleStreamWhere('s', 'c');
  return {
    async calendar() {
      const rows = await read<Omit<RosterRow, 'aliases'> & { aliases: string | null }>(
        `SELECT id,slug,display_name AS displayName,avatar_url AS avatarUrl,accent_color AS accentColor,birthday,debut_date AS debutDate,json(aliases) AS aliases
         FROM public__channel WHERE is_active=1 AND review_status='approved' AND (birthday IS NOT NULL OR debut_date IS NOT NULL)
         ORDER BY slug LIMIT 80`,
        [],
        80,
      );
      return rows.map((r) => ({ ...r, aliases: parseAliases(r.aliases) }));
    },
    async streams(wants) {
      if (wants.length === 0) return [];
      // Each want walks the (channel_id, start) expression index for one window.
      return read<StreamCandidate>(
        `WITH want AS (SELECT json_extract(value,'$.key') AS k,json_extract(value,'$.channelId') AS ch,
             json_extract(value,'$.lo') AS lo,json_extract(value,'$.hi') AS hi FROM json_each(?1))
         SELECT w.k AS key,s.platform AS platform,s.platform_video_id AS videoId,s.title AS title,s.status AS status,${ANCHOR} AS anchor
         FROM want w CROSS JOIN public__stream s INDEXED BY app_worker_stream_channel_anchor
           ON s.channel_id=w.ch AND ${ANCHOR}>=w.lo AND ${ANCHOR}<=w.hi
         CROSS JOIN public__channel c ON c.id=s.channel_id
         WHERE ${visible} LIMIT 200`,
        [JSON.stringify(wants.slice(0, 80))],
        200,
      );
    },
    async storedRefs(refs) {
      const want = [...new Set(refs)].slice(0, ITEM_LIMIT);
      if (want.length === 0) return [];
      return read<{ ref: string; slug: string }>(
        `SELECT s.platform||':'||s.platform_video_id AS ref,c.slug AS slug FROM json_each(?1) j
         CROSS JOIN public__stream s ON s.platform=substr(j.value,1,instr(j.value,':')-1) AND s.platform_video_id=substr(j.value,instr(j.value,':')+1)
         CROSS JOIN public__channel c ON c.id=s.channel_id WHERE ${visible} LIMIT ${ITEM_LIMIT}`,
        [JSON.stringify(want)],
        ITEM_LIMIT,
      );
    },
  };
}

function parseAliases(value: string | null): string[] | null {
  try {
    const parsed = JSON.parse(value ?? 'null');
    return Array.isArray(parsed) ? parsed.filter((a): a is string => typeof a === 'string') : null;
  } catch {
    return null;
  }
}

/** PostgreSQL twin for local development; production reads D1. */
export function createPostgresNewsRosterStore(): NewsRosterStore {
  return {
    async calendar() {
      return getDb()
        .select({
          id: channel.id, slug: channel.slug, displayName: channel.displayName, avatarUrl: channel.avatarUrl,
          accentColor: channel.accentColor, birthday: channel.birthday, debutDate: channel.debutDate, aliases: channel.aliases,
        })
        .from(channel)
        .where(and(eq(channel.isActive, true), eq(channel.reviewStatus, 'approved'), or(isNotNull(channel.birthday), isNotNull(channel.debutDate))))
        .orderBy(channel.slug)
        .limit(80) as Promise<RosterRow[]>;
    },
    async streams(wants) {
      if (wants.length === 0) return [];
      const anchor = sql`coalesce(${stream.actualStartAt},${stream.scheduledStartAt},${stream.createdAt})`;
      const out: StreamCandidate[] = [];
      for (const want of wants.slice(0, 80)) {
        const rows = await getDb()
          .select({ platform: stream.platform, videoId: stream.platformVideoId, title: stream.title, status: stream.status, anchor })
          .from(stream)
          .innerJoin(channel, eq(channel.id, stream.channelId))
          .where(and(eq(stream.channelId, want.channelId), sql`${anchor} BETWEEN ${`${want.lo}Z`}::timestamptz AND ${`${want.hi}Z`}::timestamptz`,
            sql.raw(visibleStreamWhere('stream', 'channel'))))
          .limit(10);
        for (const r of rows) out.push({ key: want.key, platform: r.platform, videoId: r.videoId, title: r.title, status: r.status,
          anchor: new Date(r.anchor as unknown as string).toISOString() });
      }
      return out.slice(0, 200);
    },
    async storedRefs() {
      // Local development keeps the X link; the watch-page shortcut is a D1 feature.
      return [];
    },
  };
}

export function getNewsRosterStore(): NewsRosterStore {
  return getNativeWebStore(createD1NewsRosterStore) ?? createPostgresNewsRosterStore();
}
