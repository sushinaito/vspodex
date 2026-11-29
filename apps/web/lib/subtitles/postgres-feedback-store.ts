import { getDb, sql, withQueryDeadline } from '@tsukimi/db';
import type { SubtitleObjectMetadata } from '@tsukimi/db/subtitle-objects';
import { MAX_REPORTS_PER_VIDEO, MAX_REPORTS_PER_PROFILE, MAX_REPORTS_TOTAL, type SubtitleFeedbackStore } from './feedback-store';

export function createPostgresSubtitleFeedbackStore(): SubtitleFeedbackStore {
  const db = getDb();
  return {
    // Resolve current + retained history and extract only the selected cue
    // inside Postgres. Selecting the full 100-400KB JSONB track through Drizzle
    // would send it over the Supabase connection for every report. The
    // data-modifying CTE verifies revision + raw timestamps and snapshots
    // server-owned text/model fields. Serialize the only report writer across
    // instances so all three row ceilings hold for distinct concurrent reports.
    // The guard MUST precede the CTE in a separate READ COMMITTED statement:
    // acquiring it inside the CTE would retain a pre-lock count snapshot.
    async attempt(profileId, input, objectCue = null, objectHash = null) {
      return (await withQueryDeadline(8_000, () => db.transaction(async (tx) => {
    await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
      SET LOCAL statement_timeout='5s'; SET LOCAL lock_timeout='500ms'; SET LOCAL idle_in_transaction_session_timeout='6s'`);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('subtitle_cue_feedback:capacity:v1', 0))`);
    return tx.execute(sql`
    WITH selected_revision AS MATERIALIZED (
      SELECT
        st.revision,
        st.source_lang,
        st.model,
        st.cues, st.payload_key, st.payload_sha256, st.payload_bytes, st.cue_count
      FROM subtitle_track st
      WHERE st.platform = ${input.platform}
        AND st.platform_video_id = ${input.videoId}
        AND st.target_lang = ${input.targetLang}
        AND st.revision = ${input.trackRevision}::uuid

      UNION ALL

      SELECT
        history.revision,
        history.source_lang,
        history.model,
        history.cues, history.payload_key, history.payload_sha256, history.payload_bytes, history.cue_count
      FROM subtitle_track_revision history
      WHERE history.platform = ${input.platform}
        AND history.platform_video_id = ${input.videoId}
        AND history.target_lang = ${input.targetLang}
        AND history.revision = ${input.trackRevision}::uuid
      LIMIT 1
    ), selected_track AS MATERIALIZED (
      SELECT * FROM selected_revision WHERE EXISTS (
        SELECT 1 FROM stream s JOIN channel c ON c.id=s.channel_id
        WHERE s.platform::text=${input.platform} AND s.platform_video_id=${input.videoId}
          AND NOT s.is_hidden AND NOT s.is_members_only AND c.is_active AND c.review_status='approved'
      )
    ), matching AS MATERIALIZED (
      SELECT
        st.revision AS track_revision,
        st.source_lang,
        st.model,
        cue.s,
        cue.e,
        COALESCE(cue.ja, '') AS ja,
        COALESCE(cue.zh, '') AS zh
      FROM selected_track st
      CROSS JOIN LATERAL jsonb_to_recordset(coalesce(st.cues,
        CASE WHEN st.payload_sha256=${objectHash} THEN ${JSON.stringify(objectCue ? [objectCue] : [])}::jsonb ELSE '[]'::jsonb END))
        AS cue(s integer, e integer, ja text, zh text)
      WHERE cue.s = ${input.cueStartMs}
        AND cue.e = ${input.cueEndMs}
      LIMIT 1
    ), already AS (
      -- The same report exists: an identical retry, which stays a success
      -- even when the ceilings below are reached.
      SELECT 1
      FROM subtitle_cue_feedback f
      WHERE f.user_id = ${profileId}::uuid
        AND f.platform = ${input.platform}
        AND f.platform_video_id = ${input.videoId}
        AND f.target_lang = ${input.targetLang}
        AND f.track_revision = ${input.trackRevision}::uuid
        AND f.cue_start_ms = ${input.cueStartMs}
        AND f.cue_end_ms = ${input.cueEndMs}
        AND f.reason = ${input.reason}
    ), usage AS (
      -- Both counts ride the unique index's leading (user_id, platform,
      -- platform_video_id, target_lang) columns; the profile ceiling bounds
      -- the scan itself.
      SELECT
        count(*) FILTER (
          WHERE f.platform = ${input.platform}
            AND f.platform_video_id = ${input.videoId}
            AND f.target_lang = ${input.targetLang}
        ) AS on_video,
        count(*) AS total,
        (SELECT count(*) FROM subtitle_cue_feedback) AS total_rows
      FROM subtitle_cue_feedback f
      WHERE f.user_id = ${profileId}::uuid
    ), inserted AS (
      INSERT INTO subtitle_cue_feedback (
        user_id,
        platform,
        platform_video_id,
        target_lang,
        track_revision,
        source_lang,
        model,
        cue_start_ms,
        cue_end_ms,
        source_text,
        translated_text,
        reason
      )
      SELECT
        ${profileId}::uuid,
        ${input.platform},
        ${input.videoId},
        ${input.targetLang},
        matching.track_revision,
        matching.source_lang,
        matching.model,
        matching.s,
        matching.e,
        matching.ja,
        matching.zh,
        ${input.reason}
      FROM matching, usage
      WHERE NOT EXISTS (SELECT 1 FROM already)
        AND usage.on_video < ${MAX_REPORTS_PER_VIDEO}
        AND usage.total < ${MAX_REPORTS_PER_PROFILE}
        AND usage.total_rows < ${MAX_REPORTS_TOTAL}
      ON CONFLICT (
        user_id,
        platform,
        platform_video_id,
        target_lang,
        track_revision,
        cue_start_ms,
        cue_end_ms,
        reason
      )
        DO NOTHING
      RETURNING 1
    )
    SELECT
      EXISTS (SELECT 1 FROM matching) AS found,
      EXISTS (SELECT 1 FROM inserted) AS inserted,
      EXISTS (SELECT 1 FROM already) AS already,
      usage.on_video,
      usage.total,
      usage.total_rows,
      (SELECT jsonb_build_object('payloadKey',payload_key,'payloadSha256',payload_sha256,
        'payloadBytes',payload_bytes,'cueCount',cue_count) FROM selected_track WHERE cues IS NULL) AS object
    FROM usage
  `);
  }))) as unknown as {
    found: boolean;
    inserted: boolean;
    already: boolean;
    // count(*) is bigint, which the driver hands back as a string.
    on_video: number | string;
    total: number | string;
    total_rows: number | string;
    object: SubtitleObjectMetadata | null;
  }[];

    },
    async reserveDownload(bytes) {
      const [budget] = await db.execute<{allowed:boolean}>(sql`SELECT public.reserve_subtitle_feedback_download(${bytes}::int) AS allowed`);
      return budget?.allowed === true;
    },
  };
}
