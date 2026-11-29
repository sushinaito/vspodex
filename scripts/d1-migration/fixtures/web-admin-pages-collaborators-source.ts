// Frozen PostgreSQL oracle. Query code copied verbatim from
// apps/web/app/(account)/admin/collaborators/page.tsx at 6e343ca8 (lines 19, 24, 30-50, 56-191); only the
// function wrapper and its return are added. Never edit.
import { getDb, sql, orgChannelSlugSqlList } from '@tsukimi/db';

type ReviewFilter = 'pending' | 'approved' | 'rejected';

interface MatchCandidate {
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

export async function adminCollaboratorQueueSource(status: ReviewFilter) {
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
