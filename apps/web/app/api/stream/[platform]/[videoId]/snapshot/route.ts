/**
 * Lightweight refresh endpoint for the watch page. Returns a single
 * stream row out of Postgres and returns the volatile fields the UI cares
 * about live (status, viewer count, last-update timestamp). The watch page
 * polls this every ~15 seconds; roster freshness follows the worker poll
 * loop (60s live, 120s upcoming). YouTube temp pages may also run one
 * known-video status claim (2-minute cooldown, shared 1500/day budget)
 * so an open live/scheduled guest page can persist provider-confirmed
 * scheduled→live or live→ended without a live roster host or worker.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { getDb, sql, visibleStreamWhere, withQueryDeadline } from '@tsukimi/db';
import { collaboratorRevisionSql } from '@/lib/collaborators/revision';
import { refreshKnownYoutubeVideoStatus } from '@/lib/collaborators/known-youtube-status';
import { createD1CollabReadStore } from '@/lib/collaborators/d1-read-store';
import { getNativeWebStore } from '@/lib/db/native-web-context';

export const runtime = 'nodejs';
export const maxDuration = 10;

type SnapshotRow = {
  source: 'roster' | 'external';
  collaboratorRevision: string | null;
  status: string; concurrentViewers: number | null; title: string | null;
  thumbnailUrl: string | null; actualStartAt: string | Date | null;
  actualEndAt: string | Date | null; scheduledStartAt: string | Date | null;
  updatedAt: string | Date;
};

function snapshotSelect(platform: 'youtube' | 'twitch', videoId: string) {
  return sql`
    SELECT source, status, concurrent_viewers AS "concurrentViewers", title,
      thumbnail_url AS "thumbnailUrl", actual_start_at AS "actualStartAt",
      actual_end_at AS "actualEndAt", scheduled_start_at AS "scheduledStartAt",
      updated_at AS "updatedAt", collaborator_revision AS "collaboratorRevision"
    FROM (
      SELECT 'roster'::text AS source, s.status, s.concurrent_viewers, s.title, s.thumbnail_url,
        s.actual_start_at, s.actual_end_at, s.scheduled_start_at, s.updated_at, 0 AS priority,
        ${process.env.WATCH_COLLAB_REFRESH_ENABLED === '1' ? collaboratorRevisionSql(sql`s.id`) : sql`NULL::text`} AS collaborator_revision
      FROM stream s JOIN channel c ON c.id = s.channel_id
      WHERE s.platform = ${platform} AND s.platform_video_id = ${videoId}
        AND ${sql.raw(visibleStreamWhere('s', 'c'))}
      UNION ALL
      SELECT 'external', es.status, NULL::integer, es.title, es.thumbnail_url,
        es.actual_start_at, es.actual_end_at, es.scheduled_start_at, es.updated_at, 1 AS priority, NULL::text AS collaborator_revision
      FROM external_stream es JOIN external_streamer x ON x.id = es.external_streamer_id
      WHERE es.platform = ${platform} AND es.platform_video_id = ${videoId}
        AND es.expires_at > now() AND x.review_status = 'approved'
    ) candidates ORDER BY priority LIMIT 1
  `;
}

export async function GET(
  request: NextRequest,
  ctx: { params: Promise<{ platform: string; videoId: string }> },
) {
  const { platform, videoId } = await ctx.params;
  if (platform !== 'youtube' && platform !== 'twitch') {
    return NextResponse.json({ error: 'invalid_platform' }, { status: 400 });
  }
  if (!videoId || videoId.length > 128) {
    return NextResponse.json({ error: 'invalid_video_id' }, { status: 400 });
  }

  try {
    const expiresAt = Date.now() + 8_000;
    return await withQueryDeadline(8_000, () => snapshot(platform, videoId, expiresAt), { signal: request.signal });
  } catch {
    return NextResponse.json({ error: 'temporarily_unavailable' }, {
      status: 503,
      headers: { 'Cache-Control': 'no-store', 'Retry-After': '15' },
    });
  }
}

async function snapshot(platform: 'youtube' | 'twitch', videoId: string, expiresAt: number) {
  // PostgreSQL stays the default; a native request issues one indexed D1 read.
  const native = getNativeWebStore(createD1CollabReadStore);
  const db = native ? null : getDb();
  const read = async (): Promise<readonly SnapshotRow[]> => native
    ? native.snapshot(platform, videoId, process.env.WATCH_COLLAB_REFRESH_ENABLED === '1')
    : db!.execute<SnapshotRow>(snapshotSelect(platform, videoId));
  let rows = await read();
  const first = rows[0];
  // Leave time to serialize the row even when the required read was slow.
  // The optional child must settle before its parent's deadline wins the race.
  const optionalBudgetMs = Math.min(2_500, expiresAt - Date.now() - 100);
  if (
    optionalBudgetMs > 0
    && platform === 'youtube'
    && first?.source === 'external'
    && (first.status === 'live' || first.status === 'scheduled')
  ) {
    // Bound the entire optional claim/provider/write/re-read operation.
    // A failure here must preserve the snapshot we already obtained.
    rows = await withQueryDeadline(optionalBudgetMs, async () => {
      if (await refreshKnownYoutubeVideoStatus(videoId)) {
        const updated = await read();
        return updated.length ? updated : rows;
      }
      return rows;
    }).catch(() => rows);
  }

  const row = rows[0];
  if (!row) return NextResponse.json({ error: 'not_found' }, {
    status: 404,
    headers: { 'Cache-Control': 'public, max-age=0, s-maxage=10' },
  });

  return NextResponse.json(
    {
      status: row.status,
      collaboratorRevision: row.collaboratorRevision,
      concurrentViewers: row.concurrentViewers,
      actualStartAt: row.actualStartAt == null ? null : new Date(row.actualStartAt).toISOString(),
      actualEndAt: row.actualEndAt == null ? null : new Date(row.actualEndAt).toISOString(),
      scheduledStartAt: row.scheduledStartAt == null ? null : new Date(row.scheduledStartAt).toISOString(),
      title: row.title,
      thumbnailUrl: row.thumbnailUrl,
      updatedAt: new Date(row.updatedAt).toISOString(),
    },
    {
      headers: {
        // Browser revalidates every request; CDN serves a single cached copy
        // for ~10s and serves stale up to +20s while refreshing in the
        // background. With N concurrent viewers, this drops the per-stream DB
        // load from N×4/min toward ~6/min per shared region/key — without
        // making client-perceived freshness any worse than worker cadence.
        'Cache-Control': 'public, max-age=0, s-maxage=10, stale-while-revalidate=20',
      },
    },
  );
}
