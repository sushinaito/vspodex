/**
 * Reads behind the admin pages. Every caller is an admin page that has already
 * awaited `requireAdminPage()`; nothing here checks the session, so do not
 * import these from a route handler, server action or public page.
 *
 * The PostgreSQL bodies are the page queries moved here unchanged. They stay
 * the default; a native request scope selects the D1 store instead.
 */
import {
  getDb,
  channel,
  channelPlatformLink,
  stream,
  externalStreamer,
  count,
  eq,
  desc,
  sql,
  orgChannelSlugSqlList,
} from '@tsukimi/db';
import { getNativeWebStore } from '@/lib/db/native-web-context';
import { createD1AdminPageStore } from './d1-page-store';

type ReviewStatus = 'pending' | 'approved' | 'rejected';
type Platform = 'youtube' | 'twitch';
type ReviewFilter = ReviewStatus;
export type CollaboratorReviewFilter = ReviewFilter;
export type ExternalStreamerReviewFilter = ReviewStatus | 'all';

export interface AdminStatusCount<Status extends string> {
  status: Status;
  count: number;
}

export interface AdminOverviewCounts {
  channelCounts: AdminStatusCount<ReviewStatus>[];
  streamCounts: AdminStatusCount<'scheduled' | 'live' | 'ended'>[];
}

export interface AdminChannelRow {
  id: string;
  slug: string;
  displayName: string;
  reviewStatus: ReviewStatus;
  isActive: boolean;
  avatarUrl: string | null;
  primaryPlatform: Platform;
  createdAt: Date;
  platformChannelId: string | null;
  platformHandle: string | null;
}

export interface AdminStreamRow {
  id: string;
  platform: Platform;
  platformVideoId: string;
  title: string;
  status: 'scheduled' | 'live' | 'ended';
  isHidden: boolean;
  createdAt: Date;
  channelDisplayName: string;
  channelSlug: string;
}

export interface MatchCandidate {
  id: string;
  label: string;
  score: number;
}

export interface CollabQueueRow {
  id: string;
  rawName: string;
  confidence: number;
  reviewStatus: 'pending' | 'approved' | 'rejected';
  hasRosterMatch: boolean;
  hasExternalMatch: boolean;
  streamId: string;
  videoId: string;
  streamPlatform: 'youtube' | 'twitch';
  streamTitle: string;
  hostName: string;
  rosterCandidates: MatchCandidate[];
  externalCandidates: MatchCandidate[];
}

export interface CollaboratorCountRow {
  status: ReviewFilter;
  pending_unmatched: number;
  total: number;
}

export interface AdminCollaboratorQueue {
  rows: CollabQueueRow[];
  countsRows: CollaboratorCountRow[];
}

export interface AdminExternalStreamerRow {
  id: string;
  rawName: string;
  displayName: string | null;
  platform: string | null;
  channelUrl: string | null;
  platformHandle: string | null;
  platformChannelId: string | null;
  avatarUrl: string | null;
  reviewStatus: ReviewStatus;
  createdAt: Date;
  firstSeenStreamId: string | null;
  firstSeenVideoId: string | null;
  firstSeenPlatform: Platform | null;
  firstSeenTitle: string | null;
  firstSeenHost: string | null;
  mentionCount: number;
}

export interface AdminExternalStreamers {
  rows: AdminExternalStreamerRow[];
  counts: AdminStatusCount<ReviewStatus>[];
}

export interface QuotaKeyRow {
  apiKeySuffix: string;
  unitsUsed: number;
  callsCount: number;
}

export interface QuotaTrendRow {
  date: string;
  total_units: number;
  total_calls: number;
}

export interface AdminQuotaReport {
  todayRows: QuotaKeyRow[];
  trend: QuotaTrendRow[];
}

/** /admin — channels by review status and streams by status. */
export async function adminOverviewCounts(): Promise<AdminOverviewCounts> {
  const native = getNativeWebStore(createD1AdminPageStore);
  if (native) return native.overviewCounts();
  const db = getDb();
  const [channelCounts, streamCounts] = await Promise.all([
    db
      .select({ status: channel.reviewStatus, count: count() })
      .from(channel)
      .groupBy(channel.reviewStatus),
    db.select({ status: stream.status, count: count() }).from(stream).groupBy(stream.status),
  ]);
  return { channelCounts, streamCounts };
}

/** /admin/channels — newest 200 channel × platform-link rows. */
export async function adminChannelRows(): Promise<AdminChannelRow[]> {
  const native = getNativeWebStore(createD1AdminPageStore);
  if (native) return native.channelRows();
  const db = getDb();
  const rows = await db
    .select({
      id: channel.id,
      slug: channel.slug,
      displayName: channel.displayName,
      reviewStatus: channel.reviewStatus,
      isActive: channel.isActive,
      avatarUrl: channel.avatarUrl,
      primaryPlatform: channel.primaryPlatform,
      createdAt: channel.createdAt,
      platformChannelId: channelPlatformLink.platformChannelId,
      platformHandle: channelPlatformLink.platformHandle,
    })
    .from(channel)
    .leftJoin(channelPlatformLink, eq(channelPlatformLink.channelId, channel.id))
    .orderBy(desc(channel.createdAt))
    .limit(200);
  return rows;
}

/** /admin/streams — newest 100 streams with their channel. */
export async function adminStreamRows(): Promise<AdminStreamRow[]> {
  const native = getNativeWebStore(createD1AdminPageStore);
  if (native) return native.streamRows();
  const db = getDb();
  const rows = await db
    .select({
      id: stream.id,
      platform: stream.platform,
      platformVideoId: stream.platformVideoId,
      title: stream.title,
      status: stream.status,
      isHidden: stream.isHidden,
      createdAt: stream.createdAt,
      channelDisplayName: channel.displayName,
      channelSlug: channel.slug,
    })
    .from(stream)
    .innerJoin(channel, eq(channel.id, stream.channelId))
    .orderBy(desc(stream.createdAt))
    .limit(100);
  return rows;
}

/** /admin/collaborators — review queue with top-3 candidates, plus tab counts. */
export async function adminCollaboratorQueue(status: ReviewFilter): Promise<AdminCollaboratorQueue> {
  const native = getNativeWebStore(createD1AdminPageStore);
  if (native) return native.collaboratorQueue(status);
  const db = getDb();

  // Big single query: pending rows + precomputed top-N candidates per
  // row from roster (channel) and external_streamer pools. The trigram
  // scoring expression mirrors apps/worker/src/lib/link-collaborators.ts
  // so the admin sees the same matches the worker considered.
  const rows = (await db.execute(sql`
    WITH pending AS (
      SELECT
        sc.id,
        sc.raw_name,
        sc.confidence,
        sc.review_status,
        sc.matched_channel_id,
        sc.external_streamer_id,
        s.id AS stream_id,
        s.platform_video_id,
        s.platform AS stream_platform,
        s.title,
        c.display_name AS host_name,
        sc.created_at
      FROM stream_collaborator sc
      JOIN stream s ON s.id = sc.stream_id
      JOIN channel c ON c.id = s.channel_id
      WHERE sc.review_status = ${status}
        -- For 'pending', narrow to ROSTER-side review work (no external_streamer linked,
        -- no roster match). External-streamer linked rows already surface in
        -- /admin/external-streamers and don't need separate review.
        ${status === 'pending' ? sql`AND sc.matched_channel_id IS NULL AND sc.external_streamer_id IS NULL` : sql``}
      ORDER BY sc.created_at DESC
      LIMIT 200
    ),
    roster_scored AS (
      SELECT
        p.id AS collab_id,
        ch.id AS channel_id,
        ch.display_name,
        ch.slug,
        GREATEST(
          similarity(ch.display_name, p.raw_name),
          COALESCE(similarity(ch.slug, p.raw_name), 0),
          COALESCE(similarity(regexp_replace(ch.x_handle, '^@', ''), p.raw_name), 0),
          COALESCE(
            (SELECT MAX(similarity(a, p.raw_name)) FROM unnest(ch.aliases) AS a),
            0
          )
        )::float AS score,
        ROW_NUMBER() OVER (
          PARTITION BY p.id
          ORDER BY GREATEST(
            similarity(ch.display_name, p.raw_name),
            COALESCE(similarity(ch.slug, p.raw_name), 0),
            COALESCE(similarity(regexp_replace(ch.x_handle, '^@', ''), p.raw_name), 0),
            COALESCE(
              (SELECT MAX(similarity(a, p.raw_name)) FROM unnest(ch.aliases) AS a),
              0
            )
          ) DESC
        ) AS rk
      FROM pending p
      CROSS JOIN channel ch
      WHERE ch.is_active = true
        AND ch.review_status = 'approved'
        AND ch.slug NOT IN ${sql.raw(orgChannelSlugSqlList())}
    ),
    external_scored AS (
      SELECT
        p.id AS collab_id,
        es.id AS external_id,
        COALESCE(es.display_name, es.raw_name) AS display_name,
        es.platform_handle,
        es.review_status,
        GREATEST(
          similarity(COALESCE(es.display_name, ''), p.raw_name),
          similarity(es.raw_name, p.raw_name),
          COALESCE(similarity(es.platform_handle, p.raw_name), 0)
        )::float AS score,
        ROW_NUMBER() OVER (
          PARTITION BY p.id
          ORDER BY GREATEST(
            similarity(COALESCE(es.display_name, ''), p.raw_name),
            similarity(es.raw_name, p.raw_name),
            COALESCE(similarity(es.platform_handle, p.raw_name), 0)
          ) DESC
        ) AS rk
      FROM pending p
      CROSS JOIN external_streamer es
    )
    SELECT
      p.id::text AS "id",
      p.raw_name AS "rawName",
      p.confidence,
      p.review_status AS "reviewStatus",
      (p.matched_channel_id IS NOT NULL) AS "hasRosterMatch",
      (p.external_streamer_id IS NOT NULL) AS "hasExternalMatch",
      p.stream_id::text AS "streamId",
      p.platform_video_id AS "videoId",
      p.stream_platform AS "streamPlatform",
      p.title AS "streamTitle",
      p.host_name AS "hostName",
      COALESCE(
        (SELECT jsonb_agg(jsonb_build_object(
          'id', rs.channel_id::text,
          'label', rs.display_name,
          'score', rs.score
        ) ORDER BY rs.score DESC)
        FROM roster_scored rs WHERE rs.collab_id = p.id AND rs.rk <= 3 AND rs.score > 0),
        '[]'::jsonb
      ) AS "rosterCandidates",
      COALESCE(
        (SELECT jsonb_agg(jsonb_build_object(
          'id', es.external_id::text,
          'label', es.display_name || COALESCE(' (@' || es.platform_handle || ')', '') ||
                   CASE WHEN es.review_status = 'approved' THEN '' ELSE ' [' || es.review_status || ']' END,
          'score', es.score
        ) ORDER BY es.score DESC)
        FROM external_scored es WHERE es.collab_id = p.id AND es.rk <= 3 AND es.score > 0.2),
        '[]'::jsonb
      ) AS "externalCandidates"
    FROM pending p
    ORDER BY p.created_at DESC
  `)) as unknown as CollabQueueRow[];

  // Counts must match each tab's displayed scope. Pending is filtered to
  // ROSTER-side review work (unmatched + no external_streamer link) so the
  // tab badge reflects "what's left to do". Approved/Rejected count all
  // rows in that state — including auto-approved rows and rows approved
  // via this queue — so the badges work as a recent-history readout.
  const countsRows = (await db.execute(sql`
    SELECT
      review_status AS "status",
      count(*) FILTER (WHERE matched_channel_id IS NULL AND external_streamer_id IS NULL)::int AS "pending_unmatched",
      count(*)::int AS "total"
    FROM stream_collaborator
    GROUP BY review_status
  `)) as unknown as Array<{ status: ReviewFilter; pending_unmatched: number; total: number }>;
  return { rows, countsRows };
}

/** /admin/external-streamers — newest 200 rows for the tab, plus tab counts. */
export async function adminExternalStreamers(
  status: ExternalStreamerReviewFilter,
): Promise<AdminExternalStreamers> {
  const native = getNativeWebStore(createD1AdminPageStore);
  if (native) return native.externalStreamers(status);
  const db = getDb();
  // Pull the latest 200 rows scoped to the filter, with the first-seen
  // stream's video id + host display name joined in so the reviewer can
  // click through to context. LEFT JOIN — first_seen_stream_id may have
  // been nulled out by ON DELETE SET NULL, and we still want the row.
  const baseQuery = db
    .select({
      id: externalStreamer.id,
      rawName: externalStreamer.rawName,
      displayName: externalStreamer.displayName,
      platform: externalStreamer.platform,
      channelUrl: externalStreamer.channelUrl,
      platformHandle: externalStreamer.platformHandle,
      platformChannelId: externalStreamer.platformChannelId,
      avatarUrl: externalStreamer.avatarUrl,
      reviewStatus: externalStreamer.reviewStatus,
      createdAt: externalStreamer.createdAt,
      firstSeenStreamId: externalStreamer.firstSeenStreamId,
      firstSeenVideoId: stream.platformVideoId,
      firstSeenPlatform: stream.platform,
      firstSeenTitle: stream.title,
      firstSeenHost: channel.displayName,
      mentionCount: sql<number>`
        (SELECT count(*)::int FROM stream_collaborator sc
         WHERE sc.external_streamer_id = ${externalStreamer.id})
      `,
    })
    .from(externalStreamer)
    .leftJoin(stream, eq(stream.id, externalStreamer.firstSeenStreamId))
    .leftJoin(channel, eq(channel.id, stream.channelId))
    .orderBy(desc(externalStreamer.createdAt))
    .limit(200);

  const rows =
    status === 'all'
      ? await baseQuery
      : await baseQuery.where(eq(externalStreamer.reviewStatus, status));

  const counts = await db
    .select({ status: externalStreamer.reviewStatus, count: sql<number>`count(*)::int` })
    .from(externalStreamer)
    .groupBy(externalStreamer.reviewStatus);
  return { rows, counts };
}

/**
 * /admin/quota — per-key usage for `today` and the seven-day trend ending on
 * it. `today` is the caller's Pacific quota day (`youtubeQuotaDay()`), never
 * the database's own date.
 */
export async function adminQuotaReport(today: string): Promise<AdminQuotaReport> {
  const native = getNativeWebStore(createD1AdminPageStore);
  if (native) return native.quotaReport(today);
  const db = getDb();
  // Today's per-key breakdown.
  const todayRows = await db.execute<{ apiKeySuffix: string; unitsUsed: number; callsCount: number }>(sql`
    SELECT api_key_suffix AS "apiKeySuffix",units_used::int AS "unitsUsed",calls_count::int AS "callsCount"
    FROM youtube_quota_report WHERE usage_date=${today}::date ORDER BY units_used DESC
  `);

  // Last 7 days aggregated across keys.
  const trend = await db.execute<{ date: string; total_units: number; total_calls: number }>(sql`
    SELECT to_char(usage_date, 'YYYY-MM-DD') AS date,
           SUM(units_used)::int AS total_units,
           SUM(calls_count)::int AS total_calls
    FROM youtube_quota_report
    WHERE usage_date >= ${today}::date - interval '6 days'
    GROUP BY usage_date
    ORDER BY usage_date DESC
  `);
  return { todayRows, trend };
}
