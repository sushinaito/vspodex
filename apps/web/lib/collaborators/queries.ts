import { externalLiveEnabled } from '@tsukimi/db';
import { EXTERNAL_LIVE_MAX_EVIDENCE_AGE_MS, externalLiveVerifiedUntil } from '@/lib/external-live/timing';
/**
 * Read-side queries for stream collaborators (watch-page chips + card pills).
 * Event listing stays in @/lib/events/queries; this module owns the
 * "feat." chip strip and the bulk brief lookup that annotates console cards.
 */
import { cachedQuery } from '@/lib/cached-query';
import { readPublicData } from '@/lib/cache/public-read-cache';
import {
  CO_BROADCAST_WINDOW_SECONDS,
  getDb,
  sql,
  eventChannelCountSql,
  collabSizedEventSql,
  coBroadcastSql,
  effectiveStreamEndSql,
  visibleStreamWhere,
  visibleChannelWhere,
  orgChannelSlugSqlList,
  externalStreamOrderSql,
} from '@tsukimi/db';
import {
  loadCollabLookup,
  ORG_CHANNEL_SLUGS,
  chipTokenMatches,
  collabHaystack,
} from '@/lib/streams/collab';
import { skipBuildTimeQuery } from '@/lib/db/build-time';
import { getNativeWebStore } from '@/lib/db/native-web-context';
import { createD1CollabReadStore } from './d1-read-store';

import type { StreamCollaboratorRow } from './types';

// The collaboration ⇄ co-participation size gate lives in @tsukimi/db
// (packages/db/src/collab-events.ts) — threshold, rationale, and both
// directions of the predicate. It used to be hand-copied here and in the
// worker, and the predicate hand-inlined at every call site; two of those
// sites silently forgot it. Every query in this file that reads same-event
// membership as a COLLABORATION signal must go through
// `collabSizedEventSql`. The complement (`coParticipationEventSql`) lives
// with the event-participation badge in @/lib/events/queries.

/**
 * Collaborators for a single watch-page stream — chips on the watch page.
 * Two sources, unioned + deduped by channel:
 *
 *   A. LLM-extracted `stream_collaborator` rows for THIS stream (the
 *      historical source). Includes pending rows so the chip can render
 *      a "?" hint, but pending rows never link or carry channel identity
 *      (see _collaborators.tsx).
 *
 *   B. Other approved channels with a stream in the SAME event within
 *      ±6h. This makes the chip set bidirectional — if A's page shows
 *      "feat. B" via the LLM, B's page now shows "feat. A" too via the
 *      shared event grouping, regardless of whether the LLM happened to
 *      extract the back-reference. Without this, two ungroupedly
 *      cross-mentioned streams render asymmetrically.
 *
 * Dedupe priority: LLM rows win (they preserve rawName + review_status);
 * the event-mate path is the additional reach. Returns `[]` only when
 * neither source produces anything.
 */
interface CollaboratorReadOptions {
  persistedOnly?: boolean;
  limit?: number;
  /** Row JSON bytes, before DTO projection; refresh budget accounting only. */
  onReadBytes?: (bytes: number) => void;
}

export async function getStreamCollaborators(
  streamId: string,
  options: CollaboratorReadOptions = {},
): Promise<StreamCollaboratorRow[]> {
  // Polls have their own coalescing/byte budget. Never reuse the unbounded,
  // inferred initial-render DTO cache for a persisted, bounded refresh.
  if (options.persistedOnly || options.limit != null || options.onReadBytes)
    return fetchStreamCollaborators(streamId, options);
  return readPublicData('collaborators', [streamId], () => fetchStreamCollaborators(streamId));
}

async function fetchStreamCollaborators(
  streamId: string,
  options: CollaboratorReadOptions = {},
): Promise<StreamCollaboratorRow[]> {
  // PostgreSQL stays the default; a native request reads the same rows from D1.
  const native = getNativeWebStore(createD1CollabReadStore);
  const db = native ? null : getDb();
  // Refreshes consume only persisted rows, with bounded fields and a SQL row
  // cap. Render-time callers retain the original inference behavior below.
  // Pull the host stream's title + description in parallel with the chip
  // query — we use them to synthesize fallback chips when the LLM
  // classifier hasn't reached this stream yet (Source C below). Cheap;
  // indexed lookup on stream.id (PK).
  //
  // Also pulls a `isClassified` flag — Source C is intentionally a
  // pre-classification gap-fill, not an override. Once the LLM has run
  // (stream_classification row exists), its decisions are authoritative:
  // a permanent team-roster footer (e.g. Toto's LVG members block) lists
  // teammates' handles in EVERY description, and Source C would chip them
  // as collaborators on every solo stream even when the LLM correctly
  // skipped them. Gating on classification existence keeps the gap-fill
  // behaviour during the live-tick window without letting it second-guess
  // a completed LLM verdict.
  const hostPromise = options.persistedOnly || !db ? Promise.resolve([]) : db.execute(sql`
    SELECT
      s.title,
      s.description,
      s.channel_id AS "channelId",
      (sc.stream_id IS NOT NULL) AS "isClassified"
    FROM stream s
    LEFT JOIN stream_classification sc ON sc.stream_id = s.id
    WHERE s.id = ${streamId}::uuid
  `) as unknown as Promise<
    Array<{
      title: string;
      description: string | null;
      channelId: string;
      isClassified: boolean;
    }>
  >;
  const lookupPromise = options.persistedOnly ? Promise.resolve({ channels: [] }) : loadCollabLookup();
  // One native batch carries the chip rows, their related POVs and, for
  // render-time reads, the host row.
  const nativeRead = native ? await native.collaborators(streamId, {
    persistedOnly: Boolean(options.persistedOnly),
    limit: options.limit == null ? null : Math.max(1, Math.min(24, Math.floor(options.limit))),
  }) : null;
  const rows = (nativeRead ? nativeRead.rows : await db!.execute(sql`
    WITH self_stream AS (
      SELECT
        id,
        channel_id,
        COALESCE(actual_start_at, scheduled_start_at, created_at) AS anchor_at,
        ${effectiveStreamEndSql(
          sql`actual_end_at`,
          sql`COALESCE(actual_start_at, scheduled_start_at, created_at)`,
        )} AS end_at
      FROM stream
      WHERE id = ${streamId}::uuid
    ),
    chip_rows AS (
      -- Source A.1: LLM-extracted ROSTER collaborators on THIS stream.
      -- Excludes rows where the LLM extracted a rawName but the trigram
      -- verifier found no roster match AND no external_streamer was created
      -- (matched_channel_id and external_streamer_id both NULL). Those rows
      -- have no channel identity and no URL — rendering them as bare text
      -- under the "feat." line just looks like a broken chip strip
      -- (e.g. "k4sen?", "AlphaAzur?") with no actionable link. They still
      -- live in the admin queue (/admin/collaborators) for an operator to
      -- match against the roster or an external_streamer; once that
      -- resolution lands, the chip surfaces with a proper link.
      SELECT
        sc.raw_name           AS raw_name,
        sc.review_status      AS review_status,
        sc.confidence         AS confidence,
        sc.created_at         AS created_at,
        sc.matched_channel_id AS channel_id,
        NULL::uuid            AS external_streamer_id,
        1                     AS source_priority
      FROM stream_collaborator sc
      WHERE sc.stream_id = ${streamId}::uuid
        AND sc.external_streamer_id IS NULL
        AND sc.matched_channel_id IS NOT NULL
        AND sc.review_status IN ('approved', 'pending')

      UNION ALL

      -- Source A.2: EXTERNAL collaborators on THIS stream (extracted from
      -- URLs in the description). A pending row inherits the identity's
      -- status — the chip render-gate uses external_streamer.review_status
      -- so an admin only approves the external account ONCE and every stream
      -- that mentions them auto-chips, the same way "approve a roster row
      -- once" works for Source A.1. An explicitly rejected row (a credit,
      -- an absence, a mislinked name) stays hidden.
      SELECT
        sc.raw_name              AS raw_name,
        es.review_status         AS review_status,
        sc.confidence            AS confidence,
        sc.created_at            AS created_at,
        NULL::uuid               AS channel_id,
        sc.external_streamer_id  AS external_streamer_id,
        1                        AS source_priority
      FROM stream_collaborator sc
      JOIN external_streamer es ON es.id = sc.external_streamer_id
      WHERE sc.stream_id = ${streamId}::uuid
        AND sc.review_status <> 'rejected'

      UNION ALL

      -- Source B: same-event co-broadcasts within ±6h, excluding the
      -- host's own channel. Marked approved because event grouping
      -- already requires an approved-channel participant.
      SELECT
        NULL::text                 AS raw_name,
        'approved'::review_status  AS review_status,
        1.0::float                 AS confidence,
        s_co.created_at            AS created_at,
        s_co.channel_id            AS channel_id,
        NULL::uuid                 AS external_streamer_id,
        2                          AS source_priority
      FROM self_stream ss
      JOIN stream_event_stream ses_self ON ses_self.stream_id = ss.id
      JOIN stream_event_stream ses_co ON ses_co.event_id = ses_self.event_id
        AND ses_co.stream_id != ss.id
      JOIN stream s_co ON s_co.id = ses_co.stream_id
      JOIN channel cco ON cco.id = s_co.channel_id
      WHERE s_co.channel_id != ss.channel_id
        AND ${sql.raw(visibleStreamWhere('s_co', 'cco'))}
        -- Only draw teammate chips from COLLAB-sized events. In a large
        -- co-participation event (tournament / VCR server) co-members aren't
        -- collaborators — they may be opponents — so they must not render as
        -- "feat." chips. Larger events surface via the co-participation badge.
        AND ${collabSizedEventSql(eventChannelCountSql(sql`ses_self.event_id`))}
        -- Mirror the matcher's org-channel blocklist (link-collaborators.ts)
        -- so org accounts can't appear as a chip via the event-mate path
        -- either. Curated list — when an event genuinely has the org as a
        -- participant we don't want it mixed in with the member chips.
        AND cco.slug NOT IN ${sql.raw(orgChannelSlugSqlList())}
        -- Genuine co-broadcast, not merely "started within 6h". Without the
        -- overlap half, the host's NEXT unrelated broadcast inherits the
        -- just-finished collab's chips — see coBroadcastSql for the case that
        -- motivated this (如月れん's SF6 mirror wearing her APEX partners).
        AND ${coBroadcastSql(
          sql`ss.anchor_at`,
          sql`ss.end_at`,
          sql`COALESCE(s_co.actual_start_at, s_co.scheduled_start_at, s_co.created_at)`,
          effectiveStreamEndSql(
            sql`s_co.actual_end_at`,
            sql`COALESCE(s_co.actual_start_at, s_co.scheduled_start_at, s_co.created_at)`,
          ),
        )}
    ),
    deduped_matched AS (
      -- For matched rows (channel_id IS NOT NULL), collapse to one row per
      -- channel. We can't use DISTINCT ON + ordering tricks because Source A
      -- (LLM) and Source B (event-mate) carry complementary signal: A keeps
      -- the raw extracted name, B is intrinsically approved (event grouping
      -- already required an approved channel). When BOTH fire for the same
      -- channel, the chip should keep A's rawName AND promote to approved —
      -- a same-event co-broadcast is strong enough evidence to override an
      -- LLM "pending" verdict driven by a low trigram score.
      -- Prefer Source A's rawName so we render the LLM's exact extraction
      -- ("Halちゃん"). Falls through to channel.display_name later when NULL.
      -- Column order MUST match deduped_external for the UNION ALL below.
      SELECT
        (ARRAY_AGG(raw_name ORDER BY source_priority)
          FILTER (WHERE raw_name IS NOT NULL))[1] AS raw_name,
        -- Approved if ANY source confirms. Otherwise pending (Source A
        -- pending only). 'rejected' can't appear here because Source A
        -- already filters to approved/pending.
        CASE WHEN BOOL_OR(review_status = 'approved')
          THEN 'approved'::review_status
          ELSE 'pending'::review_status
        END AS review_status,
        MAX(confidence) AS confidence,
        MIN(created_at) AS created_at,
        channel_id,
        NULL::uuid AS external_streamer_id
      FROM chip_rows
      WHERE channel_id IS NOT NULL
      GROUP BY channel_id
    ),
    deduped_external AS (
      -- Same-stream dedup for external chips. The extractor already
      -- dedupes by (platform, handle) before insert so each external row
      -- here is unique within a stream, but the GROUP BY is defensive
      -- (e.g. two different rawNames pointing at the same external_streamer).
      SELECT
        (ARRAY_AGG(raw_name ORDER BY created_at))[1] AS raw_name,
        CASE WHEN BOOL_OR(review_status = 'approved')
          THEN 'approved'::review_status
          ELSE 'pending'::review_status
        END AS review_status,
        MAX(confidence) AS confidence,
        MIN(created_at) AS created_at,
        NULL::uuid AS channel_id,
        external_streamer_id
      FROM chip_rows
      WHERE external_streamer_id IS NOT NULL
      GROUP BY external_streamer_id
    ),
    final AS (
      -- Source A.1 now requires matched_channel_id IS NOT NULL, so the
      -- "unmatched" lane (channel_id IS NULL AND external_streamer_id IS
      -- NULL) is empty by construction — the union below covers every
      -- remaining row shape.
      SELECT raw_name, review_status, confidence, created_at, channel_id, external_streamer_id FROM deduped_matched
      UNION ALL
      SELECT raw_name, review_status, confidence, created_at, channel_id, external_streamer_id FROM deduped_external
    )
    SELECT
      ${options.persistedOnly ? sql`CASE WHEN octet_length(sco.raw_name) <= 256 THEN sco.raw_name END` : sql`sco.raw_name`}      AS "rawName",
      sco.review_status AS "reviewStatus",
      c.id              AS "channelId",
      ${options.persistedOnly ? sql`CASE WHEN octet_length(c.slug) <= 256 THEN c.slug END` : sql`c.slug`}            AS "channelSlug",
      ${options.persistedOnly ? sql`CASE WHEN octet_length(c.display_name) <= 256 THEN c.display_name END` : sql`c.display_name`}    AS "channelDisplayName",
      ${options.persistedOnly ? sql`CASE WHEN octet_length(c.avatar_url) <= 512 THEN c.avatar_url END` : sql`c.avatar_url`}      AS "channelAvatarUrl",
      es.id                  AS "externalId",
      ${options.persistedOnly ? sql`CASE WHEN octet_length(es.display_name) <= 256 THEN es.display_name END` : sql`es.display_name`}        AS "externalDisplayName",
      ${options.persistedOnly ? sql`CASE WHEN octet_length(es.channel_url) <= 512 THEN es.channel_url END` : sql`es.channel_url`}         AS "externalChannelUrl",
      ${options.persistedOnly ? sql`CASE WHEN octet_length(es.platform) <= 32 THEN es.platform END` : sql`es.platform`}            AS "externalPlatform",
      ${options.persistedOnly ? sql`CASE WHEN octet_length(es.avatar_url) <= 512 THEN es.avatar_url END` : sql`es.avatar_url`}          AS "externalAvatarUrl",
      ${externalLiveEnabled() ? sql`CASE WHEN EXISTS(SELECT 1 FROM stream h WHERE h.id=${streamId}::uuid AND h.status<>'ended')
          THEN COALESCE(ext_stream.platform::text,
            -- Expired/failed checks remove LIVE, not the known platform for this
            -- host's exact POV. Account replacement clears the current pointer.
            (SELECT q.platform FROM external_streamer_live_state q
              JOIN LATERAL external_live_accounts(es.id) a ON a.platform=q.platform AND a.account_key=q.account_key
              JOIN external_stream b ON b.id=q.current_stream_id AND b.external_streamer_id=es.id AND b.platform::text=q.platform
              JOIN stream_collaborator sc ON sc.stream_id=${streamId}::uuid AND sc.external_streamer_id=es.id
                AND sc.review_status<>'rejected' AND b.id IN(sc.external_youtube_stream_id,sc.external_twitch_stream_id)
              WHERE q.external_streamer_id=es.id AND q.checked_at IS NOT NULL
              -- A newer offline poll must not promote an older broadcast.
              ORDER BY b.actual_start_at DESC NULLS LAST,b.created_at DESC,(q.platform=es.platform::text) DESC LIMIT 1),
            (SELECT a.platform FROM external_live_accounts(es.id) a ORDER BY (a.platform=es.platform::text) DESC LIMIT 1)) END` : sql`NULL::text`} AS "permanentPlatform",
      ext_stream.platform           AS "externalActivePlatform",
      ${options.persistedOnly ? sql`CASE WHEN octet_length(ext_stream.platform_video_id) <= 128 THEN ext_stream.platform_video_id END` : sql`ext_stream.platform_video_id`}  AS "externalActiveVideoId",
      ext_stream.status             AS "externalActiveStatus",
      ext_stream.last_polled_at AS "externalActiveCheckedAt",
      COALESCE(ext_stream.last_polled_at>now()-${EXTERNAL_LIVE_MAX_EVIDENCE_AGE_MS}*interval '1 millisecond',false) AS "externalLiveVerified",
      partner.platform           AS "relatedPlatform",
      ${options.persistedOnly ? sql`CASE WHEN octet_length(partner.platform_video_id) <= 128 THEN partner.platform_video_id END` : sql`partner.platform_video_id`}  AS "relatedVideoId",
      partner.status             AS "relatedStatus"
    FROM final sco
    -- Gate on the same is_active / approved / non-org filters as Source B.
    -- Source A's matched_channel_id can point at an inactive, rejected, or
    -- org-blocklisted channel (e.g. a row written before the blocklist was
    -- introduced, or a manual review that's since changed). When the join
    -- fails, c.* is NULL and the chip falls back to rawName-only rendering
    -- in the UI — never surfacing a channel identity we wouldn't show
    -- elsewhere on the site.
    LEFT JOIN channel c ON c.id = sco.channel_id
      AND ${sql.raw(visibleChannelWhere('c'))}
      AND c.slug NOT IN ${sql.raw(orgChannelSlugSqlList())}
    -- External streamer chips are gated on the external_streamer row being
    -- admin-approved. Pending external_streamer rows fail this join and
    -- get filtered out by the WHERE below — admins promote each external
    -- account once after sanity-checking the displayName / avatar, then
    -- every host that mentions them chips automatically.
    LEFT JOIN external_streamer es ON es.id = sco.external_streamer_id
      AND es.review_status = 'approved'
    -- Live first, then the nearest schedule or newest archive. Drives
    -- the chip's internal /watch/... link (vs. off-site
    -- channel_url). The LATERAL form picks the latest stream per row
    -- without affecting the row count. Falls back to NULL when no temp
    -- page exists or all have expired — the chip then renders off-site.
    -- OFFSET 0 keeps the nested live-state test correlated to each person.
    -- Production's hashed EXISTS plan otherwise reused a different person's
    -- result: initial and bounded refresh reads dropped opposite live guests.
    LEFT JOIN LATERAL (
      SELECT es2.platform, es2.platform_video_id, es2.status, es2.last_polled_at
      FROM external_stream es2
      WHERE es2.external_streamer_id = es.id
        AND ${externalLiveEnabled() ? sql`EXISTS(
          SELECT 1 FROM stream h WHERE h.id=${streamId}::uuid AND (
            (h.status<>'ended' AND EXISTS(SELECT 1 FROM external_streamer_live_state q
              JOIN LATERAL external_live_accounts(es.id) a ON a.platform=q.platform AND a.account_key=q.account_key
              WHERE q.external_streamer_id=es.id AND q.current_stream_id=es2.id AND q.state='live' AND q.checked_at>now()-${EXTERNAL_LIVE_MAX_EVIDENCE_AGE_MS}*interval '1 millisecond' OFFSET 0))
            OR (h.status='ended' AND es2.expires_at>now() AND EXISTS(SELECT 1 FROM stream_collaborator c
              WHERE c.stream_id=h.id AND c.external_streamer_id=es.id AND c.review_status<>'rejected' AND (es2.id IN(c.external_youtube_stream_id,c.external_twitch_stream_id) OR es2.detected_via_stream_id=h.id)))
          ))` : sql`es2.expires_at > now()`}
      ORDER BY ${externalStreamOrderSql('es2')}
      LIMIT 1
    ) ext_stream ON true
    -- Partner stream lookup for the chip's LIVE / SOON / VOD badge.
    -- Originally event-gated (required stream_event_stream row on both
    -- sides). That misses a real case: a chip channel that is currently
    -- live within the host's ±6h window but whose stream was not grouped
    -- into the same event (e.g. empty-description host, plain-text "GG"
    -- in title instead of #GG, etc.). Without a partner we would render
    -- a chip with no status badge and a fallback /channel/ link, which
    -- looks like "they are not live" to the user even though they are.
    --
    -- Widened lookup: any stream from the chipped channel within ±6h of
    -- the host. Ranked so shared-event partners still win when present
    -- (preserves the old behavior for the common tournament case), and
    -- the fall-through prefers live > scheduled > ended and then closest
    -- start time so an alt-account or unrelated concurrent broadcast
    -- can not beat the actual collab POV.
    LEFT JOIN LATERAL (
      SELECT s2.platform, s2.platform_video_id, s2.status
      FROM stream src
      JOIN stream s2 ON s2.channel_id = c.id
        AND s2.id != src.id
        AND s2.is_hidden = false
        AND ABS(EXTRACT(EPOCH FROM (
          COALESCE(s2.actual_start_at, s2.scheduled_start_at, s2.created_at)
          - COALESCE(src.actual_start_at, src.scheduled_start_at, src.created_at)
        ))) <= ${CO_BROADCAST_WINDOW_SECONDS}
      WHERE src.id = ${streamId}::uuid
      ORDER BY
        EXISTS (
          SELECT 1 FROM stream_event_stream sesh
          JOIN stream_event_stream sesp ON sesp.event_id = sesh.event_id
          WHERE sesh.stream_id = src.id AND sesp.stream_id = s2.id
        ) DESC,
        (s2.status = 'live') DESC,
        (s2.status = 'scheduled') DESC,
        ABS(EXTRACT(EPOCH FROM (
          COALESCE(s2.actual_start_at, s2.scheduled_start_at, s2.created_at)
          - COALESCE(src.actual_start_at, src.scheduled_start_at, src.created_at)
        ))) ASC
      LIMIT 1
    ) partner ON true
    WHERE
      -- Drop external chip rows whose external_streamer didn't clear the
      -- approved gate above (LEFT JOIN matched no row). Roster rows
      -- (external_streamer_id NULL) pass through unconditionally — Source
      -- A.1 already requires matched_channel_id IS NOT NULL so there are
      -- no "rawName-only" rows in this final set anymore.
      sco.external_streamer_id IS NULL OR es.id IS NOT NULL
    ORDER BY
      (sco.review_status = 'approved') DESC,
      sco.confidence DESC,
      sco.created_at ASC
    ${options.limit == null ? sql`` : sql`LIMIT ${Math.max(1, Math.min(24, Math.floor(options.limit)))}`}
  `)) as Array<{
    rawName: string | null;
    reviewStatus: 'approved' | 'pending' | 'rejected';
    channelId: string | null;
    channelSlug: string | null;
    channelDisplayName: string | null;
    channelAvatarUrl: string | null;
    externalId: string | null;
    externalDisplayName: string | null;
    externalChannelUrl: string | null;
    externalPlatform: string | null;
    externalAvatarUrl: string | null;
    permanentPlatform: 'youtube' | 'twitch' | null;
    externalActivePlatform: 'youtube' | 'twitch' | null;
    externalActiveVideoId: string | null;
    externalActiveStatus: 'live' | 'scheduled' | 'ended' | null;
    externalActiveCheckedAt: string | Date | null;
    externalLiveVerified: boolean;
    relatedPlatform: 'youtube' | 'twitch' | null;
    relatedVideoId: string | null;
    relatedStatus: 'live' | 'scheduled' | 'ended' | null;
  }>;

  options.onReadBytes?.(Buffer.byteLength(JSON.stringify(rows)));

  const chips: StreamCollaboratorRow[] = rows.map((r) => ({
    // Source A always has a rawName; Source B (event-mate-only chip) sets
    // it to NULL. Fall back to the channel display name (roster) or the
    // external streamer's display name so the chip always has a label.
    rawName: r.rawName ?? r.channelDisplayName ?? r.externalDisplayName ?? '',
    reviewStatus: r.reviewStatus,
    channel:
      r.channelId && r.channelSlug && r.channelDisplayName
        ? {
            id: r.channelId,
            slug: r.channelSlug,
            displayName: r.channelDisplayName,
            avatarUrl: r.channelAvatarUrl,
          }
        : null,
    external:
      r.externalId
        ? {
            id: r.externalId,
            // displayName may not be admin-cleaned yet; fall back to the
            // raw extracted handle so the chip never renders empty.
            displayName: r.externalDisplayName ?? r.rawName ?? '',
            channelUrl: r.externalChannelUrl,
            platform: r.externalPlatform,
            avatarUrl: r.externalAvatarUrl,
            ...(r.permanentPlatform ? {permanentPlatform:r.permanentPlatform} : {}),
            activeStream:
              r.externalActivePlatform && r.externalActiveVideoId && r.externalActiveStatus
                ? {
                    platform: r.externalActivePlatform,
                    platformVideoId: r.externalActiveVideoId,
                    status: r.externalActiveStatus,
                    liveVerified: r.externalLiveVerified,
                    verifiedUntil: externalLiveVerifiedUntil(r.externalActiveCheckedAt),
                  }
                : null,
          }
        : null,
    relatedStream:
      r.relatedPlatform && r.relatedVideoId && r.relatedStatus
        ? {
            platform: r.relatedPlatform,
            platformVideoId: r.relatedVideoId,
            status: r.relatedStatus,
          }
        : null,
  }));

  // Source C — title/description token scan fallback. The LLM classifier
  // can lag by minutes (live tick) to days (when the worker is wedged or
  // rate-limited), and the chip strip stays empty in the meantime. Scan
  // the host stream's title + description for any approved channel's slug
  // / handle / curated alias as a substring — when one matches and that
  // channel isn't already chipped via Source A or B, append a synthetic
  // chip.
  //
  // Uses `chipTokens` (not `tokens`) so we never surface a chip via a
  // display-name substring or a 3-char ASCII alias — those routinely
  // collide with words inside sponsor copy / boilerplate description text.
  // Also excludes org channels (mirroring Source A/B), so a roster row for
  // an official account can't ride a display-name match onto the strip.
  //
  // Gated on the stream being UNCLASSIFIED. Once the LLM has produced a
  // stream_classification row, its decisions are authoritative — many
  // hosts pin a fixed team-roster footer (LVG / IBG / CRG / 公式メンバー)
  // listing teammates' handles in every description, and a post-
  // classification Source C pass would chip them as collaborators on
  // every solo stream even when the LLM correctly skipped them. The
  // gap-fill purpose still applies before the LLM runs, so keep firing
  // Source C there; just don't second-guess a completed verdict.
  const [sourceHostRows, lookup] = await Promise.all([hostPromise, lookupPromise]);
  const host = (nativeRead ? nativeRead.host : sourceHostRows)[0];
  const ORG_SET = new Set<string>(ORG_CHANNEL_SLUGS);
  if (host && !host.isClassified && lookup.channels.length > 0) {
    // Title-only when the description is a permanent team-roster footer
    // (LVG / IBG / CRG / 公式メンバー). The classification gate above already
    // covers the steady state, but a stream spends its first minutes
    // unclassified and the live tick renders it — without this a footer
    // teammate chips onto every brand-new stream during that window.
    const haystack = collabHaystack(
      host.title,
      host.description,
      host.channelId,
      lookup.channels,
    );
    const alreadyChipped = new Set<string>();
    for (const c of chips) if (c.channel) alreadyChipped.add(c.channel.id);
    const fallback: StreamCollaboratorRow[] = [];
    for (const ch of lookup.channels) {
      if (ch.channelId === host.channelId) continue;
      if (alreadyChipped.has(ch.channelId)) continue;
      if (ORG_SET.has(ch.slug)) continue;
      if (ch.chipTokens.length === 0) continue;
      if (!ch.chipTokens.some((tok) => chipTokenMatches(haystack, tok))) continue;
      fallback.push({
        inferred: true,
        rawName: ch.displayName,
        reviewStatus: 'approved',
        channel: {
          id: ch.channelId,
          slug: ch.slug,
          displayName: ch.displayName,
          avatarUrl: ch.avatarUrl,
        },
        external: null,
        relatedStream: null,
      });
    }
    // Source A.1 now requires matched_channel_id IS NOT NULL, so no chip
    // can reach this point without a `channel` or `external` set. Append
    // the Source C fallback directly — there's nothing to dedupe against
    // anymore (the old "kinakoさん plain text colliding with a Source C
    // hit" case is impossible now). Kept the SQL-side dedup against
    // alreadyChipped above so a channel matched via the LLM isn't
    // duplicated by Source C.
    if (fallback.length > 0) return [...chips, ...fallback];
  }
  return chips;
}

interface CollaboratorBrief {
  kind: 'roster' | 'external';
  /** Stable id for React keys + dedup (channel.id for roster, external_streamer.id for externals). */
  id: string;
  displayName: string;
  avatarUrl: string | null;
}

/**
 * Bulk lookup: for each `streamId`, return the list of collaborator briefs
 * (avatar + display name) for the popover preview rendered next to the
 * collab count pill on console cards. The union is LLM-approved +
 * same-event co-broadcasts + external-streamer approved + Source C token
 * fallback; callers derive the pill count from `briefs.length`, so the
 * popover and the count can't disagree.
 *
 * Cached behind {@link getStreamCollaboratorBriefsCached}. The id list is
 * deduped AND SORTED here, before it becomes the cache key: `unstable_cache`
 * keys on `JSON.stringify(args)`, so an unsorted list would give the same
 * feed a different key on every render just because the DB returned the rows
 * in a different order — and, worse, two different id lists must never
 * collide, since serving one request's collaborators for another request's
 * streams would put the wrong faces on the wrong cards. Sorted-unique is
 * both canonical and injective, which is exactly what the key needs.
 */
export async function getStreamCollaboratorBriefs(
  streamIds: string[],
): Promise<Map<string, CollaboratorBrief[]>> {
  const ids = Array.from(new Set(streamIds)).filter(Boolean).sort();
  if (ids.length === 0) return new Map();
  // The cached layer returns entries, not a Map: `unstable_cache` round-trips
  // its payload through JSON, and a Map survives that as `{}` — a bug that
  // only shows up on a cache HIT, i.e. never in a cold local test.
  const { entries, unclassifiedHosts } = await getStreamCollaboratorBriefsCached(ids);
  const byHost = new Map<string, Map<string, CollaboratorBrief>>();
  for (const [hostId, briefs] of entries) {
    const m = new Map<string, CollaboratorBrief>();
    for (const b of briefs) m.set(`${b.kind}:${b.id}`, b);
    byHost.set(hostId, m);
  }

  // Source C — JS-side token fallback against title+description, for hosts
  // the LLM classifier hasn't reached yet. This runs HERE, at plain scope,
  // and must never move back inside the cached callback above: awaiting one
  // `unstable_cache` (loadCollabLookup) from inside another's callback is the
  // nesting that hung renders to the function timeout (see the note on
  // getSubtitledVideoKeys in lib/subtitles/queries.ts). Worse than the local
  // hang, the stuck in-flight promise is shared by cache key, so the watch
  // page's PLAIN loadCollabLookup callers (getStreamCollaborators,
  // getLiveCollaboratorStreams) dedupe onto it and hang too — the feed
  // poisons an unrelated route. At plain scope loadCollabLookup's own
  // 300s / `collab-lookup` cache also actually serves reads, which the
  // nested call path always bypassed.
  //
  // `unclassifiedHosts` is empty for essentially every production render
  // (feed streams are classified within minutes), so the common path adds
  // zero work. The rows ride inside the cached payload rather than being
  // re-queried per render to keep this a per-15s-window cost, not a
  // per-render one.
  if (unclassifiedHosts.length > 0) {
    const lookup = await loadCollabLookup();
    if (lookup.channels.length > 0) {
      const ORG_SET = new Set<string>(ORG_CHANNEL_SLUGS);
      for (const h of unclassifiedHosts) {
        // Same roster-footer downgrade as the chip strip's Source C — a
        // card pill must not assert a teammate the footer merely lists.
        const haystack = collabHaystack(h.title, h.description, h.channelId, lookup.channels);
        const map = byHost.get(h.id) ?? new Map<string, CollaboratorBrief>();
        for (const ch of lookup.channels) {
          if (ch.channelId === h.channelId) continue;
          const key = `roster:${ch.channelId}`;
          if (map.has(key)) continue;
          if (ORG_SET.has(ch.slug)) continue;
          if (ch.chipTokens.length === 0) continue;
          if (ch.chipTokens.some((tok) => chipTokenMatches(haystack, tok))) {
            map.set(key, {
              kind: 'roster',
              id: ch.channelId,
              displayName: ch.displayName,
              avatarUrl: ch.avatarUrl,
            });
          }
        }
        byHost.set(h.id, map);
      }
    }
  }

  const out = new Map<string, CollaboratorBrief[]>();
  for (const [hostId, map] of byHost) {
    out.set(
      hostId,
      Array.from(map.values()).sort((a, b) =>
        a.displayName.localeCompare(b.displayName, undefined, { sensitivity: 'base' }),
      ),
    );
  }
  return out;
}

/**
 * Cached core of {@link getStreamCollaboratorBriefs}. `ids` MUST arrive
 * deduped and sorted — see the wrapper for why.
 *
 * 15s / `tags: ['streams']` mirrors `listLiveStreams`, which is where the
 * ids come from: the briefs annotate those exact cards, so holding them any
 * longer would let a pill outlive the feed row it decorates.
 *
 * Returns the SQL-derived briefs (Sources A.1 / B / A.2) plus the raw rows
 * for any host the LLM classifier hasn't reached yet; the WRAPPER runs the
 * Source C token fallback over those at plain scope. This callback must not
 * await `loadCollabLookup` (or any other `unstable_cache`) itself: the
 * nested call's in-flight promise can fail to settle, and because it is
 * shared by cache key, plain callers of the same key on OTHER routes dedupe
 * onto it and hang with us — see the Source C comment in the wrapper.
 */
const getStreamCollaboratorBriefsCached = cachedQuery(
  async (
    ids: string[],
  ): Promise<{
    entries: Array<[string, CollaboratorBrief[]]>;
    unclassifiedHosts: Array<{
      id: string;
      title: string;
      description: string | null;
      channelId: string;
    }>;
  }> => {
    if (skipBuildTimeQuery()) {
      return { entries: [], unclassifiedHosts: [] };
    }
    const native = getNativeWebStore(createD1CollabReadStore);
    // Both statements travel in one native batch; PostgreSQL stays the default.
    const nativeRead = native ? await native.briefs(ids) : null;
    const db = native ? null : getDb();
    const idList = sql.join(
      ids.map((id) => sql`${id}::uuid`),
      sql`, `,
    );
    const rows = (nativeRead ? nativeRead.rows : await db!.execute(sql`
      WITH host_streams AS (
        SELECT id, channel_id,
          COALESCE(actual_start_at, scheduled_start_at, created_at) AS anchor_at,
          ${effectiveStreamEndSql(
            sql`actual_end_at`,
            sql`COALESCE(actual_start_at, scheduled_start_at, created_at)`,
          )} AS end_at
        FROM stream
        WHERE id IN (${idList})
      ),
      host_events AS MATERIALIZED (
        SELECT hs.id AS host_id, ses.event_id
        FROM host_streams hs
        JOIN stream_event_stream ses ON ses.stream_id = hs.id
      ),
      -- Read only events belonging to these hosts, once per event. Keep all
      -- members here: hidden/unapproved channels still count toward the size
      -- gate. Filtering them first could turn a tournament into a collab.
      relevant_event_members AS MATERIALIZED (
        SELECT ses.event_id, s.id, s.channel_id, s.actual_start_at,
               s.scheduled_start_at, s.created_at, s.actual_end_at,
               s.is_hidden, s.platform, s.platform_video_id
        FROM (SELECT DISTINCT event_id FROM host_events) he
        JOIN stream_event_stream ses ON ses.event_id = he.event_id
        JOIN stream s ON s.id = ses.stream_id
      ),
      event_sizes AS MATERIALIZED (
        SELECT event_id, COUNT(DISTINCT channel_id) AS channel_count
        FROM relevant_event_members
        GROUP BY event_id
      ),
      partner_channels AS (
        -- Source A.1: approved + matched LLM rows.
        --
        -- Deliberately NARROWER than the watch-page chip strip, which also
        -- admits 'pending' (getStreamCollaborators Source A.1). A pending row
        -- is an unverified trigram match, so the chip strip renders it as
        -- rawName-only text with no avatar and no link (_collaborators.tsx
        -- gates identity on \`!isPending\`). A brief IS channel identity —
        -- avatar + display name in the card popover — with no equivalent
        -- "unverified" rendering, so admitting pending rows here would assert
        -- a channel the watch page refuses to name. Note this does not lose
        -- event-corroborated rows: when a pending LLM row's channel is also a
        -- same-event co-broadcast, Source B below re-adds it — exactly the
        -- pending→approved promotion the chip query does in \`deduped_matched\`.
        SELECT hs.id AS host_id,
               sc.matched_channel_id AS channel_id,
               NULL::uuid AS external_id
        FROM host_streams hs
        JOIN stream_collaborator sc ON sc.stream_id = hs.id
        JOIN channel c ON c.id = sc.matched_channel_id
        WHERE sc.review_status = 'approved'
          AND sc.matched_channel_id IS NOT NULL
          AND sc.matched_channel_id <> hs.channel_id
          AND ${sql.raw(visibleChannelWhere('c'))}
          AND c.slug NOT IN ${sql.raw(orgChannelSlugSqlList())}

        UNION

        -- Source B: same-event co-broadcasts within ±6h.
        SELECT hs.id AS host_id,
               s_co.channel_id AS channel_id,
               NULL::uuid AS external_id
        FROM host_streams hs
        JOIN host_events he ON he.host_id = hs.id
        JOIN event_sizes esz ON esz.event_id = he.event_id
        JOIN relevant_event_members s_co ON s_co.event_id = he.event_id
          AND s_co.id <> hs.id
        JOIN channel cco ON cco.id = s_co.channel_id
        WHERE s_co.channel_id <> hs.channel_id
          AND ${sql.raw(visibleStreamWhere('s_co', 'cco'))}
          -- Same COLLAB-sized-event gate as the watch-page chip strip
          -- (getStreamCollaborators Source B). Without it a stream inside a
          -- 26-channel tournament rendered a "Collab +18" card pill naming 18
          -- people while /watch for that same stream showed one chip and the
          -- neutral "also in this event" badge — the feed asserting a
          -- collaboration the canonical surface explicitly refuses to claim.
          AND ${collabSizedEventSql(sql`esz.channel_count`)}
          AND cco.slug NOT IN ${sql.raw(orgChannelSlugSqlList())}
          -- Same genuine-co-broadcast gate as the watch-page chip strip, so a
          -- card pill can't claim a collab the watch page refuses to show.
          AND ${coBroadcastSql(
            sql`hs.anchor_at`,
            sql`hs.end_at`,
            sql`COALESCE(s_co.actual_start_at, s_co.scheduled_start_at, s_co.created_at)`,
            effectiveStreamEndSql(
              sql`s_co.actual_end_at`,
              sql`COALESCE(s_co.actual_start_at, s_co.scheduled_start_at, s_co.created_at)`,
            ),
          )}

        UNION

        -- Source A.2: external streamers (admin-approved).
        SELECT hs.id AS host_id,
               NULL::uuid AS channel_id,
               es.id AS external_id
        FROM host_streams hs
        JOIN stream_collaborator sc ON sc.stream_id = hs.id
        JOIN external_streamer es ON es.id = sc.external_streamer_id
        WHERE sc.external_streamer_id IS NOT NULL
          AND sc.review_status <> 'rejected'
          AND es.review_status = 'approved'
      )
      SELECT
        pk.host_id            AS "hostId",
        pk.channel_id         AS "channelId",
        pk.external_id        AS "externalId",
        c.display_name        AS "channelDisplayName",
        c.avatar_url          AS "channelAvatarUrl",
        es.display_name       AS "externalDisplayName",
        es.raw_name           AS "externalRawName",
        es.avatar_url         AS "externalAvatarUrl"
      FROM partner_channels pk
      LEFT JOIN channel c ON c.id = pk.channel_id
      LEFT JOIN external_streamer es ON es.id = pk.external_id
    `)) as Array<{
      hostId: string;
      channelId: string | null;
      externalId: string | null;
      channelDisplayName: string | null;
      channelAvatarUrl: string | null;
      externalDisplayName: string | null;
      externalRawName: string | null;
      externalAvatarUrl: string | null;
    }>;

    const byHost = new Map<string, Map<string, CollaboratorBrief>>();
    for (const r of rows) {
      const host = byHost.get(r.hostId) ?? new Map<string, CollaboratorBrief>();
      if (r.channelId && r.channelDisplayName) {
        const key = `roster:${r.channelId}`;
        if (!host.has(key)) {
          host.set(key, {
            kind: 'roster',
            id: r.channelId,
            displayName: r.channelDisplayName,
            avatarUrl: r.channelAvatarUrl,
          });
        }
      } else if (r.externalId) {
        const key = `external:${r.externalId}`;
        if (!host.has(key)) {
          host.set(key, {
            kind: 'external',
            id: r.externalId,
            displayName: r.externalDisplayName ?? r.externalRawName ?? '',
            avatarUrl: r.externalAvatarUrl,

          });
        }
      }
      byHost.set(r.hostId, host);
    }

    // Hosts the LLM classifier hasn't reached yet, for the wrapper's Source C
    // fallback. The gate is expressed in SQL (`sc.stream_id IS NULL`), not in
    // JS, because `description` is the single heaviest column in the schema
    // (~2KB × ~30k rows) and this is a FEED path: in production every
    // feed-eligible stream is classified within minutes, so this returns zero
    // rows — and zero description bytes — for essentially every fill. The
    // rows ride inside the cached payload (rather than being re-queried by
    // the wrapper per render) so the window where they exist costs one query
    // per 15s cache window, not one per render.
    const unclassifiedHosts = (nativeRead ? nativeRead.unclassifiedHosts : await db!.execute(sql`
      SELECT s.id AS "id", s.title, s.description, s.channel_id AS "channelId"
      FROM stream s
      LEFT JOIN stream_classification sc ON sc.stream_id = s.id
      WHERE s.id IN (${idList})
        AND sc.stream_id IS NULL
    `)) as Array<{
      id: string;
      title: string;
      description: string | null;
      channelId: string;
    }>;

    const entries: Array<[string, CollaboratorBrief[]]> = [];
    for (const [hostId, map] of byHost) {
      entries.push([hostId, Array.from(map.values())]);
    }
    return { entries, unclassifiedHosts };
  },
  // v2: payload shape changed from a bare entries array to
  // {entries, unclassifiedHosts}. The key bump guarantees no deployment ever
  // reads an old-shape entry as the new shape.
  ['stream-collaborator-briefs', 'v2'],
  { revalidate: 15, tags: ['streams'] },
);
