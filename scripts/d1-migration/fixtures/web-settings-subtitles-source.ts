'use server';

import {
  getDb,
  userProfile,
  eq,
  sql,
  withQueryDeadline,
} from '@tsukimi/db';
import { descriptor, readSubtitleObject, storageConfig, type SubtitleObjectMetadata } from '@tsukimi/db/subtitle-objects';
import { getSession } from '@/lib/auth/session';
import { requireProfile, type ActionResult } from './kernel';
import { consume } from '@/lib/security/rate-limit';
import { isUuid } from '@/lib/utils';
import { subtitleAppearanceSchema } from '@/lib/subtitles/appearance';
import {
  isSubtitleFeedbackReason,
  type SubtitleFeedbackReason,
} from '@/lib/subtitles/feedback';

/**
 * Absolute ceilings on stored reports, on top of the per-minute rate limit.
 *
 * The limiter alone bounds speed, not volume: it is per-process, so parallel
 * requests landing on different Vercel instances each get a fresh 12/min
 * bucket, and a patient script can still walk every published cue × every
 * reason — ~1.6M distinct rows (~790 MB at ~495 B/row) against a database
 * with ~45 MB of headroom before the publisher's size guard trips. Mirrors
 * notes.ts's MAX_NOTES_PER_STREAM: one count in the same statement, refuse
 * past the line. Per-video keeps one account from carpeting a track; per-profile
 * bounds the account's total at ~250 KB, so the table can only grow with the
 * number of real signed-in reporters.
 */
const MAX_REPORTS_PER_VIDEO = 40;
const MAX_REPORTS_PER_PROFILE = 500;
/**
 * Table-wide ceiling. The per-profile cap bounds one account, not the sum:
 * ~110 accounts at their cap (an account farm, or a year of real reporters)
 * is ~45 MB with the four indexes — the whole free-tier headroom, and the
 * publisher's 460 MB size guard would then refuse every subtitle publish.
 * 30,000 rows is ~24 MB worst case; raise it deliberately, with a reader and
 * a retention policy, not by accident. A count over the created_at index.
 */
const MAX_REPORTS_TOTAL = 30_000;

/**
 * Persist "don't show the AI-subtitle notice again" for the signed-in viewer.
 *
 * Deliberately does NOT call revalidatePath: this fires from the watch page
 * while a player is mounted, and revalidating /watch is what killed the live
 * player in the notes-panel regression (#713/#714). The client already knows
 * it acknowledged — it doesn't need the server tree back.
 *
 * Returns ok:false for anonymous callers rather than throwing; the checkbox is
 * only offered to signed-in viewers, so this is the belt to that suspenders.
 */
export async function acknowledgeAiSubtitleNoticeAction(): Promise<{ ok: boolean }> {
  const session = await getSession();
  if (!session?.profile) return { ok: false };

  const db = getDb();
  await db
    .update(userProfile)
    .set({ aiSubtitleNoticeAckAt: new Date(), updatedAt: new Date() })
    .where(eq(userProfile.id, session.profile.id));

  return { ok: true };
}

export interface ReportSubtitleFeedbackInput {
  platform: 'youtube' | 'twitch';
  videoId: string;
  trackRevision: string;
  targetLang: string;
  cueStartMs: number;
  cueEndMs: number;
  reason: SubtitleFeedbackReason;
}

/**
 * Log one fixed-reason report for the exact cue the viewer selected.
 *
 * The browser sends only identity coordinates plus the immutable revision it
 * received from the CDN. Source/translated text and model metadata are copied
 * from that server-owned revision here, preventing a forged client from
 * turning this structured feature into arbitrary-text storage.
 */
export async function reportSubtitleFeedbackAction(
  input: ReportSubtitleFeedbackInput,
): Promise<ActionResult> {
  const profile = await requireProfile();

  if (
    !input ||
    typeof input !== 'object' ||
    (input.platform !== 'youtube' && input.platform !== 'twitch') ||
    typeof input.videoId !== 'string' ||
    input.videoId.length < 1 ||
    input.videoId.length > 255 ||
    typeof input.trackRevision !== 'string' ||
    !isUuid(input.trackRevision) ||
    input.targetLang !== 'zh-Hant' ||
    !Number.isInteger(input.cueStartMs) ||
    !Number.isInteger(input.cueEndMs) ||
    input.cueStartMs < 0 ||
    input.cueEndMs <= input.cueStartMs ||
    // PostgreSQL `integer` ceiling, rather than an arbitrary stream length.
    input.cueEndMs > 2_147_483_647 ||
    !isSubtitleFeedbackReason(input.reason)
  ) {
    return { ok: false, error: 'Invalid subtitle feedback.' };
  }

  // Human-speed ceiling. The unique index also makes identical retries a
  // no-op, while still allowing one cue to carry multiple distinct problems.
  const gate = consume(`subtitle-feedback:${profile.id}`, 12, 60 * 1000);
  if (!gate.allowed) return { ok: false, error: 'Too many reports. Please try again later.' };

  const db = getDb();
  // Resolve current + retained history and extract only the selected cue
  // inside Postgres. Selecting the full 100-400KB JSONB track through Drizzle
  // would send it over the Supabase connection for every report. The
  // data-modifying CTE verifies revision + raw timestamps and snapshots
  // server-owned text/model fields. Serialize the only report writer across
  // instances so all three row ceilings hold for distinct concurrent reports.
  // The guard MUST precede the CTE in a separate READ COMMITTED statement:
  // acquiring it inside the CTE would retain a pre-lock count snapshot.
  const attempt = async (objectCue: unknown = null, objectHash: string | null = null) => (await withQueryDeadline(8_000, () => db.transaction(async (tx) => {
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
      WHERE f.user_id = ${profile.id}::uuid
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
      WHERE f.user_id = ${profile.id}::uuid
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
        ${profile.id}::uuid,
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

  let row: Awaited<ReturnType<typeof attempt>>[number] | undefined;
  try {
    row = (await attempt())[0];
  } catch {
    // Lock contention and ambiguous commit failures are safe to retry through
    // the existing identity key; never replay a write automatically.
    return {ok:false,error:'Subtitle feedback is temporarily unavailable. Please try again later.'};
  }
  if (!row?.found && row?.object) {
    if (row.already) return {ok:true};
    if (Number(row.on_video)>=MAX_REPORTS_PER_VIDEO || Number(row.total)>=MAX_REPORTS_PER_PROFILE || Number(row.total_rows)>=MAX_REPORTS_TOTAL) {
      return {ok:false,error:'Report limit reached for this account or video.'};
    }
    try {
      const metadata = descriptor(row.object);
      const config = storageConfig();
      const [budget] = await db.execute<{allowed:boolean}>(sql`SELECT public.reserve_subtitle_feedback_download(${metadata.payloadBytes}::int) AS allowed`);
      if (!budget?.allowed) return {ok:false,error:'Subtitle feedback is temporarily unavailable. Please try again later.'};
      // Both capacity transactions end before/after this external HTTP wait.
      const {cues} = await readSubtitleObject(metadata,config);
      const cue = cues.find(value => value && typeof value==='object' &&
        Number((value as {s?:unknown}).s)===input.cueStartMs && Number((value as {e?:unknown}).e)===input.cueEndMs);
      if (cue) row = (await attempt(cue,metadata.payloadSha256))[0];
    } catch {
      return {ok:false,error:'Subtitle feedback is temporarily unavailable. Please try again later.'};
    }
  }
  if (!row?.found) return { ok: false, error: 'Subtitle line not found.' };
  if (!row.inserted && !row.already) {
    // Refused by the statement. Decide why from the same snapshot rather
    // than assuming: a concurrent identical report (two tabs, a retried
    // action after a dropped response) also lands here — it lost the unique
    // index race, which is the same outcome as the retry branch above.
    const capped =
      Number(row.on_video) >= MAX_REPORTS_PER_VIDEO ||
      Number(row.total) >= MAX_REPORTS_PER_PROFILE ||
      Number(row.total_rows) >= MAX_REPORTS_TOTAL;
    if (capped) return { ok: false, error: 'Report limit reached for this account or video.' };
  }

  // Never revalidate /watch: doing so remounts the player. The report has no
  // read-side state on this page anyway.
  return { ok: true };
}

/** One explicit save; never refresh/revalidate the mounted watch player. */
export async function saveSubtitleAppearanceAction(input: unknown): Promise<{ ok: boolean }> {
  const parsed = subtitleAppearanceSchema.safeParse(input);
  if (!parsed.success) return { ok: false };
  const session = await getSession();
  if (!session?.profile) return { ok: false };
  if (!consume(`subtitle-appearance:${session.profile.id}`, 6, 60_000).allowed) {
    return { ok: false };
  }
  try {
    await getDb().update(userProfile)
      .set({ subtitleAppearance: parsed.data, updatedAt: new Date() })
      .where(eq(userProfile.id, session.profile.id));
    return { ok: true };
  } catch {
    return { ok: false };
  }
}
