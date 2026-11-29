import { currentExternalBroadcastSql } from '@/lib/external-live/current-sql';
import { getNativeWebStore } from '@/lib/db/native-web-context';
import { createD1MultiViewStore } from './d1-multi-view-store';
/**
 * Pre-populates the multi-view grid with collaborators of a host stream
 * who are *currently live* within ±6h of the host's anchor time.
 *
 * Mirrors the partner-channel set produced by
 * {@link import('@/lib/collaborators/queries').getStreamCollaboratorBriefs}, but
 * restricted to partners with an active live stream and shaped for the
 * multi-view caller.
 *
 * Includes both:
 *   - **Roster** collaborators (Source A.1 + B): partners with a `stream.status
 *     = 'live'` row in the `stream` table.
 *   - **External** collaborators (Source A.2): approved external_streamers
 *     with an active `external_stream.status IN ('live', 'scheduled')` row
 *     that hasn't expired. The temp watch page acts as the player target.
 *
 * The two are unioned but returned with distinct kinds so the caller can
 * route external IDs to the external_stream player path.
 *
 * The staging public-read experiment can reuse completed results for 15s
 * within a Node runtime. The default remains a fresh read per render.
 */
import {
  getDb,
  sql,
  eventChannelCountSql,
  collabSizedEventSql,
  orgChannelSlugSqlList,
  CO_BROADCAST_WINDOW_SECONDS,
  externalSlotSql,
  visibleStreamWhere,
} from '@tsukimi/db';
import { readPublicData } from '@/lib/cache/public-read-cache';
import {
  loadCollabLookup,
  ORG_CHANNEL_SLUGS,
  chipTokenMatches,
  collabHaystack,
} from '@/lib/streams/collab';
import { SECONDARY_LIMIT } from '@/lib/multi-view';
// ±6h around the host anchor — the shared co-broadcast window, so this
// suggester can never drift from the chip / event-participation queries.

/**
 * Tile payload for a roster collaborator's live stream. Field names match
 * multi-view `LiveCandidate` / `OngoingEventRosterStream` so the watch page
 * can pass these straight into `PlayerSurface.extraCandidates`.
 *
 * `/api/streams/live` caps at the top-24 by viewers. The suggest banner
 * (and auto-enter) dispatch only stream IDs; without this payload those
 * IDs never resolve into secondary tiles when the collaborator is outside
 * that cap.
 */
export interface RosterLiveCandidate {
  id: string;
  platform: 'youtube' | 'twitch';
  platformVideoId: string;
  title: string;
  thumbnailUrl: string | null;
  concurrentViewers: number | null;
  channel: {
    id: string;
    slug: string;
    displayName: string;
    avatarUrl: string | null;
    platformHandle: string | null;
  };
}

interface LiveCollaboratorBase {
  /**
   * The collaborator's stream UUID. For roster collaborators this is
   * `stream.id`; for externals it's `external_stream.id`.
   */
  streamId: string;
  /** Roster channel's display name, or external_streamer.display_name. */
  channelDisplayName: string;
  /** Roster channel's avatar URL, or external_streamer.avatar_url. May be null. */
  channelAvatarUrl: string | null;
}

export type LiveCollaboratorBrief =
  | (LiveCollaboratorBase & {
      kind: 'roster';
      /** Render-time inference; preserve until classification replaces it. */
      inferred?: true;
      candidate: RosterLiveCandidate;
    })
  | (LiveCollaboratorBase & { kind: 'external' });

/**
 * Roster live-collaborator tiles for `PlayerSurface.extraCandidates`.
 * Externals already travel through `getExternalCollaboratorCandidates`.
 */
export function extraCandidatesFromLiveCollaborators(
  collaborators: readonly LiveCollaboratorBrief[],
): RosterLiveCandidate[] {
  const out: RosterLiveCandidate[] = [];
  for (const c of collaborators) {
    if (c.kind === 'roster') out.push(c.candidate);
  }
  return out;
}

/**
 * Richer brief used by the multi-view candidate panel. Externals are passed
 * to PlayerSurface as a static prop (they're not in `/api/streams/live`)
 * and need the platform + videoId + handle to render a player tile + chat.
 */
export interface ExternalCollaboratorCandidate {
  /** Stable identity lets an already-selected POV follow a same-platform restart. */
  externalStreamerId?: string;
  /** `external_stream.id`. Used as the multi-view `candidateId`. */
  streamId: string;
  platform: 'youtube' | 'twitch';
  /** `external_stream.platform_video_id` — drives the player iframe URL. */
  platformVideoId: string;
  title: string;
  thumbnailUrl: string | null;
  status: 'live' | 'scheduled' | 'ended';
  displayName: string;
  avatarUrl: string | null;
  /** Required for Twitch chat embed. Falls back to platform_handle. */
  channelHandle: string | null;
}


/** Suggestions share the player's secondary-tile budget, excluding the host. */
const MAX_SUGGESTIONS = SECONDARY_LIMIT;

interface LiveStreamRow {
  streamId: string;
  channelId: string;
  displayName: string;
  avatarUrl: string | null;
  /** Epoch seconds of the partner's anchor moment, for tie-breaking. */
  startedAtEpoch: number;
  /** True if this live stream shares a `stream_event` row with the host. */
  sharesEvent: boolean;
  platform: 'youtube' | 'twitch';
  platformVideoId: string;
  title: string;
  thumbnailUrl: string | null;
  concurrentViewers: number | null;
  channelSlug: string;
  platformHandle: string | null;
}

function toRosterCandidate(row: LiveStreamRow): RosterLiveCandidate {
  return {
    id: row.streamId,
    platform: row.platform,
    platformVideoId: row.platformVideoId,
    title: row.title,
    thumbnailUrl: row.thumbnailUrl,
    concurrentViewers: row.concurrentViewers,
    channel: {
      id: row.channelId,
      slug: row.channelSlug,
      displayName: row.displayName,
      avatarUrl: row.avatarUrl,
      platformHandle: row.platformHandle,
    },
  };
}

export async function getLiveCollaboratorStreams(
  hostStreamId: string,
): Promise<LiveCollaboratorBrief[]> {
  return readPublicData('live-collaborators', [hostStreamId], () => fetchLiveCollaboratorStreams(hostStreamId));
}

async function fetchLiveCollaboratorStreams(hostStreamId: string): Promise<LiveCollaboratorBrief[]> {
  if (!hostStreamId) return [];
  const native = getNativeWebStore(createD1MultiViewStore);
  const db = native ? null : getDb();

  // Fetch the host meta first — we need its title/description for Source C
  // and its channel_id so we can exclude it from the partner set.
  //
  // `isClassified` mirrors getStreamCollaborators: Source C is a
  // PRE-classification gap-fill, never an override of a completed LLM
  // verdict. See the gate below.
  const hostRows = (native ? await native.host(hostStreamId) : await db!.execute(sql`
    SELECT
      s.id,
      s.channel_id AS "channelId",
      s.title,
      s.description,
      (sc.stream_id IS NOT NULL) AS "isClassified"
    FROM stream s
    LEFT JOIN stream_classification sc ON sc.stream_id = s.id
    WHERE s.id = ${hostStreamId}::uuid
    LIMIT 1
  `)) as Array<{
    id: string;
    channelId: string;
    title: string;
    description: string | null;
    isClassified: boolean;
  }>;
  const host = hostRows[0];
  if (!host) return [];

  // Sources A.1 + B from getStreamCollaboratorBriefs, expressed as partner
  // channel IDs only. (A.2 / externals are skipped — see file header.)
  const partnerRows = (native ? await native.partnerChannels(hostStreamId) : await db!.execute(sql`
    WITH host_stream AS (
      SELECT id, channel_id,
        COALESCE(actual_start_at, scheduled_start_at, created_at) AS anchor_at
      FROM stream
      WHERE id = ${hostStreamId}::uuid
    )
    -- Source A.1: approved + matched LLM rows.
    SELECT DISTINCT sc.matched_channel_id AS "channelId"
    FROM host_stream hs
    JOIN stream_collaborator sc ON sc.stream_id = hs.id
    JOIN channel c ON c.id = sc.matched_channel_id
    WHERE sc.review_status = 'approved'
      AND sc.matched_channel_id IS NOT NULL
      AND sc.matched_channel_id <> hs.channel_id
      AND c.is_active = true
      AND c.review_status = 'approved'
      AND c.slug NOT IN ${sql.raw(orgChannelSlugSqlList())}

    UNION

    -- Source B: same-event co-broadcasts within ±6h.
    SELECT DISTINCT s_co.channel_id AS "channelId"
    FROM host_stream hs
    JOIN stream_event_stream ses_self ON ses_self.stream_id = hs.id
    JOIN stream_event_stream ses_co ON ses_co.event_id = ses_self.event_id
      AND ses_co.stream_id <> hs.id
    JOIN stream s_co ON s_co.id = ses_co.stream_id
    JOIN channel cco ON cco.id = s_co.channel_id
    WHERE s_co.channel_id <> hs.channel_id
      AND s_co.is_hidden = false
      AND cco.is_active = true
      AND cco.review_status = 'approved'
      -- Same COLLAB-sized-event gate as the two surfaces this mirrors
      -- (events/queries.ts getStreamCollaborators + getStreamCollaboratorBriefs
      -- Source B). The suggest banner says "watch them together", which is a
      -- teammate claim; in a large co-participation event (tournament, VCR
      -- server) co-members may be OPPONENTS, and an ungated join here would
      -- auto-mount five random bracket entrants into the host's grid.
      AND ${collabSizedEventSql(eventChannelCountSql(sql`ses_self.event_id`))}
      AND cco.slug NOT IN ${sql.raw(orgChannelSlugSqlList())}
      AND ABS(EXTRACT(EPOCH FROM (
        COALESCE(s_co.actual_start_at, s_co.scheduled_start_at, s_co.created_at)
        - hs.anchor_at
      ))) <= ${CO_BROADCAST_WINDOW_SECONDS}
  `)) as Array<{ channelId: string }>;

  const partnerChannelIds = new Set<string>();
  const inferredChannelIds = new Set<string>();
  for (const r of partnerRows) {
    if (r.channelId) partnerChannelIds.add(r.channelId);
  }

  // Source C: JS-side title+description token scan against the collab
  // lookup. Mirrors the fallback in getStreamCollaboratorBriefs so this
  // function's partner set is a strict subset (channels with a live stream)
  // of the popover's partner set.
  //
  // Gated on the host being UNCLASSIFIED, matching getStreamCollaborators.
  // This gate used to be missing here, which made the suggest banner the
  // most permissive collab surface on the page — strictly wider than the
  // chip strip it sits above. Toto's LoL collab (odstVoOcFhc) is the case
  // that surfaced it: the LLM had classified the stream correctly (ゆうひ /
  // ちせ / ぽん / カツディオン, no one else), but her permanent LVG footer names
  // 花芽なずな in every description, so an ungated Source C admitted Nazuna
  // and auto-mounted her unrelated VCR Rust broadcast as a POV. Once the
  // classifier has ruled, its verdict stands; before it runs, the gap-fill
  // below still applies.
  const lookup = await loadCollabLookup();
  if (!host.isClassified && lookup.channels.length > 0) {
    const orgSet = new Set<string>(ORG_CHANNEL_SLUGS);
    // Title-only when the description is a team-roster footer — the same
    // downgrade the worker's reverse-mention linker applies. Otherwise the
    // pre-classification window would still admit footer teammates.
    const haystack = collabHaystack(
      host.title,
      host.description,
      host.channelId,
      lookup.channels,
    );
    for (const ch of lookup.channels) {
      if (ch.channelId === host.channelId) continue;
      if (partnerChannelIds.has(ch.channelId)) continue;
      if (orgSet.has(ch.slug)) continue;
      if (ch.chipTokens.length === 0) continue;
      if (ch.chipTokens.some((tok) => chipTokenMatches(haystack, tok))) {
        partnerChannelIds.add(ch.channelId);
        inferredChannelIds.add(ch.channelId);
      }
    }
  }

  // Fetch each partner channel's currently-live stream (if any), within the
  // ±6h window of the host's anchor. A partner with multiple concurrent
  // live streams (rare — main + alt account) gets ranked so we pick the
  // one most likely to be the actual collab.
  //
  // Skipped when there are no roster partners — the SQL `IN ()` clause is
  // invalid when empty, and we'd be querying nothing anyway. The
  // external-picks query below still runs so hosts whose only collaborators
  // are external talents (e.g. cross-organization scrim hosts) still get a
  // suggest banner.
  type LiveRow = {
    streamId: string;
    channelId: string;
    displayName: string;
    avatarUrl: string | null;
    startedAtEpoch: string | number;
    sharesEvent: boolean;
    platform: 'youtube' | 'twitch';
    platformVideoId: string;
    title: string;
    thumbnailUrl: string | null;
    concurrentViewers: number | string | null;
    channelSlug: string;
    platformHandle: string | null;
  };
  let liveRows: LiveRow[] = [];
  if (partnerChannelIds.size > 0) {
    const partnerIdList = sql.join(
      Array.from(partnerChannelIds).map((id) => sql`${id}::uuid`),
      sql`, `,
    );
    liveRows = (native ? await native.roster(hostStreamId, [...partnerChannelIds]) : await db!.execute(sql`
      WITH host_stream AS (
        SELECT id, channel_id,
          COALESCE(actual_start_at, scheduled_start_at, created_at) AS anchor_at
        FROM stream
        WHERE id = ${hostStreamId}::uuid
      ),
      host_events AS (
        SELECT event_id FROM stream_event_stream WHERE stream_id = ${hostStreamId}::uuid
      )
      SELECT
        s.id                 AS "streamId",
        s.channel_id         AS "channelId",
        s.platform           AS "platform",
        s.platform_video_id  AS "platformVideoId",
        s.title              AS "title",
        s.thumbnail_url      AS "thumbnailUrl",
        s.concurrent_viewers AS "concurrentViewers",
        c.display_name       AS "displayName",
        c.avatar_url         AS "avatarUrl",
        c.slug               AS "channelSlug",
        cpl.platform_handle  AS "platformHandle",
        EXTRACT(EPOCH FROM COALESCE(s.actual_start_at, s.scheduled_start_at, s.created_at))::bigint AS "startedAtEpoch",
        EXISTS (
          SELECT 1
          FROM stream_event_stream ses
          WHERE ses.stream_id = s.id
            AND ses.event_id IN (SELECT event_id FROM host_events)
        )                    AS "sharesEvent"
      FROM stream s
      JOIN channel c ON c.id = s.channel_id
      LEFT JOIN channel_platform_link cpl
        ON cpl.channel_id = c.id
       AND cpl.platform = s.platform
      JOIN host_stream hs ON true
      WHERE s.channel_id IN (${partnerIdList})
        AND s.status = 'live'
        AND s.is_hidden = false
        AND c.is_active = true
        AND c.review_status = 'approved'
        AND c.slug NOT IN ${sql.raw(orgChannelSlugSqlList())}
        AND s.id <> hs.id
        AND ABS(EXTRACT(EPOCH FROM (
          COALESCE(s.actual_start_at, s.scheduled_start_at, s.created_at) - hs.anchor_at
        ))) <= ${CO_BROADCAST_WINDOW_SECONDS}
    `)) as LiveRow[];
  }

  // Collapse to one stream per channel. Prefer the live stream that shares
  // a stream_event with the host (almost certainly the actual collab POV);
  // tie-break by most-recently-started so an alt account that came online
  // first doesn't win over the channel's main feed.
  //
  // `sharesEvent` above is deliberately NOT size-gated, unlike the Source B
  // join that built `partnerChannelIds`. It never admits a channel — the
  // partner set is already fixed by then — it only picks which of one
  // partner's concurrent streams to mount. Even in a large co-participation
  // event, "this POV is in the same event as the host" is still the best
  // available hint for which broadcast is the relevant one, so applying the
  // gate here would only degrade the tie-break with no correctness gain.
  const byChannel = new Map<string, LiveStreamRow>();
  for (const r of liveRows) {
    const candidate: LiveStreamRow = {
      streamId: r.streamId,
      channelId: r.channelId,
      displayName: r.displayName,
      avatarUrl: r.avatarUrl,
      startedAtEpoch: Number(r.startedAtEpoch),
      sharesEvent: r.sharesEvent,
      platform: r.platform,
      platformVideoId: r.platformVideoId,
      title: r.title,
      thumbnailUrl: r.thumbnailUrl,
      concurrentViewers:
        r.concurrentViewers == null ? null : Number(r.concurrentViewers),
      channelSlug: r.channelSlug,
      platformHandle: r.platformHandle,
    };
    const existing = byChannel.get(r.channelId);
    if (!existing) {
      byChannel.set(r.channelId, candidate);
      continue;
    }
    if (candidate.sharesEvent && !existing.sharesEvent) {
      byChannel.set(r.channelId, candidate);
      continue;
    }
    if (candidate.sharesEvent === existing.sharesEvent &&
        candidate.startedAtEpoch > existing.startedAtEpoch) {
      byChannel.set(r.channelId, candidate);
    }
  }

  // Locale-aware deterministic ordering by display name.
  const sorted = Array.from(byChannel.values()).sort((a, b) =>
    a.displayName.localeCompare(b.displayName, undefined, { sensitivity: 'base' }),
  );

  const rosterPicks: LiveCollaboratorBrief[] = sorted
    .slice(0, MAX_SUGGESTIONS)
    .map((row) => ({
      streamId: row.streamId,
      channelDisplayName: row.displayName,
      channelAvatarUrl: row.avatarUrl,
      kind: 'roster' as const,
      ...(inferredChannelIds.has(row.channelId) ? {inferred: true as const} : {}),
      candidate: toRosterCandidate(row),
    }));

  // External collaborators — approved external_streamers mentioned on the
  // host whose temp watch page is currently live. The chip-strip query
  // (getStreamCollaborators) already powers the chip; we mirror its source
  // here so the banner / panel sees the same set.
  //
  // Dedup against roster: when the external_stream's (platform, video_id)
  // already shows up as a roster stream (i.e. the same broadcast is tracked
  // by both pipelines), drop the external row — the roster brief above
  // already covered it and including both would double-count the talent
  // in the banner's "X is live" copy.
  //
  // One row per STREAMER (`DISTINCT ON (x.id)`, freshest anchor wins), not
  // per external_stream row. A Twitch broadcast that changed ids mid-life
  // (ephemeral stream-id → VOD-id) can leave a stale `live` row beside the
  // real one, and a per-row select would auto-mount the talent twice.
  const externalRows = (native ? await native.externalBriefs(hostStreamId, MAX_SUGGESTIONS) : await db!.execute(sql`
    SELECT * FROM (
      SELECT DISTINCT ON (x.id)
        es_active.id            AS "streamId",
        x.display_name          AS "displayName",
        x.raw_name              AS "rawName",
        x.avatar_url            AS "avatarUrl"
      FROM stream_collaborator sc
      JOIN external_streamer x ON x.id = sc.external_streamer_id
      JOIN external_stream es_active ON es_active.external_streamer_id = x.id
      LEFT JOIN stream roster_dup
        ON roster_dup.platform = es_active.platform
       AND roster_dup.platform_video_id = es_active.platform_video_id
      WHERE sc.stream_id = ${hostStreamId}::uuid
        AND sc.review_status <> 'rejected'
        AND x.review_status = 'approved'
        AND es_active.status = 'live'
        AND ${currentExternalBroadcastSql('es_active','x','sc')}
        AND roster_dup.id IS NULL
      ORDER BY
        x.id,
        COALESCE(es_active.actual_start_at, es_active.scheduled_start_at, es_active.created_at) DESC
    ) per_streamer
    ORDER BY "displayName" ASC NULLS LAST
    LIMIT ${MAX_SUGGESTIONS}
  `)) as Array<{
    streamId: string;
    displayName: string | null;
    rawName: string;
    avatarUrl: string | null;
  }>;

  const externalPicks: LiveCollaboratorBrief[] = externalRows.map((r) => ({
    streamId: r.streamId,
    channelDisplayName: r.displayName || r.rawName,
    channelAvatarUrl: r.avatarUrl,
    kind: 'external' as const,
  }));

  // Cap the unioned result. Roster picks come first so an event-grouped
  // shared broadcast still gets top placement.
  return [...rosterPicks, ...externalPicks].slice(0, MAX_SUGGESTIONS);
}

/**
 * Active external collaborators for a host stream — anything the temp watch
 * page system has already materialised for an approved external_streamer
 * mentioned on the host. Returns live and scheduled rows; the panel uses
 * status to render the "LIVE / SOON" badge and decide whether the chat
 * embed is reachable.
 *
 * Distinct from {@link getLiveCollaboratorStreams}:
 *   - That function returns live-only briefs for the suggest banner (which
 *     opens a multi-view grid immediately).
 *   - This function returns the richer shape (platform, videoId, handle,
 *     thumbnail) needed to render a candidate tile in the picker panel.
 */
export async function getExternalCollaboratorCandidates(
  hostStreamId: string,
): Promise<ExternalCollaboratorCandidate[]> {
  return readPublicData('external-collaborators', [hostStreamId], () => fetchExternalCollaboratorCandidates(hostStreamId));
}

async function fetchExternalCollaboratorCandidates(hostStreamId: string): Promise<ExternalCollaboratorCandidate[]> {
  if (!hostStreamId) return [];
  const native = getNativeWebStore(createD1MultiViewStore);
  const db = native ? null : getDb();
  // Dedupe against roster: when an external_streamer's most recent live
  // temp page points at the same (platform, platform_video_id) as a roster
  // `stream` row, the candidate panel already surfaces it via
  // `/api/streams/live`. Including the external row too would render the
  // same broadcast twice. The LEFT-JOIN-IS-NULL clause drops those.
  //
  // Also restricted to status='live' to match the roster live-only rule;
  // a scheduled external is reachable via the chip strip's temp page link
  // but doesn't belong in a "tiles to mount right now" picker.
  //
  // `DISTINCT ON (x.id)`: one candidate per streamer, freshest anchor first
  // — the same "latest temp page" rule the chip strip's LATERAL uses. This
  // used to be `DISTINCT ON (es_active.id)`, i.e. a no-op, so when a Twitch
  // talent had a stale `live` row under the ephemeral stream-id next to the
  // current VOD-id row, the picker offered — and auto-mounted — both.
  const rows = (native ? await native.externalCandidates(hostStreamId) : await db!.execute(sql`
    SELECT DISTINCT ON (x.id)
      es_active.id                  AS "streamId",
      x.id AS "externalStreamerId",
      es_active.platform            AS "platform",
      es_active.platform_video_id   AS "platformVideoId",
      es_active.title               AS "title",
      es_active.thumbnail_url       AS "thumbnailUrl",
      es_active.status              AS "status",
      x.display_name                AS "displayName",
      x.raw_name                    AS "rawName",
      x.avatar_url                  AS "avatarUrl",
      -- Chat embed needs the login of the slot this page belongs to.
      ${externalSlotSql('x', sql`es_active.platform`, 'handle')} AS "platformHandle"
    FROM stream_collaborator sc
    JOIN external_streamer x ON x.id = sc.external_streamer_id
    JOIN external_stream es_active ON es_active.external_streamer_id = x.id
    LEFT JOIN stream roster_dup
      ON roster_dup.platform = es_active.platform
     AND roster_dup.platform_video_id = es_active.platform_video_id
    WHERE sc.stream_id = ${hostStreamId}::uuid
      AND sc.review_status <> 'rejected'
      AND x.review_status = 'approved'
      AND ${currentExternalBroadcastSql('es_active','x','sc')}
      AND es_active.status = 'live'
      AND roster_dup.id IS NULL
    ORDER BY
      x.id,
      COALESCE(es_active.actual_start_at, es_active.scheduled_start_at, es_active.created_at) DESC
  `)) as Array<{
    streamId: string;
    externalStreamerId: string;
    platform: 'youtube' | 'twitch';
    platformVideoId: string;
    title: string | null;
    thumbnailUrl: string | null;
    status: 'live' | 'scheduled' | 'ended';
    displayName: string | null;
    rawName: string;
    avatarUrl: string | null;
    platformHandle: string | null;
  }>;
  return rows.map((r) => ({
    streamId: r.streamId,
    ...(process.env.EXTERNAL_LIVE_PAGES_ENABLED === '1' ? {externalStreamerId:r.externalStreamerId} : {}),
    platform: r.platform,
    platformVideoId: r.platformVideoId,
    title: r.title ?? r.displayName ?? r.rawName,
    thumbnailUrl: r.thumbnailUrl,
    status: r.status,
    displayName: r.displayName || r.rawName,
    avatarUrl: r.avatarUrl,
    channelHandle: r.platformHandle,
  }));
}

/** A live roster stream an external guest is appearing on. */
export interface LiveGuestHost { streamId: string; displayName: string }

/** An external collaborator of any live roster stream, for the picker. */
export interface LiveGuestCandidate extends ExternalCollaboratorCandidate {
  /** Every live member stream the guest is credited on. */
  hosts: LiveGuestHost[];
}

/** Hard cap on one response, matching `/api/streams/live`. */
export const LIVE_GUEST_LIMIT = 24;

/**
 * External collaborators currently live on ANY live roster stream, so the
 * picker can offer a guest who is with another member, not only the guests
 * of the page's own stream. Same eligibility rules as
 * {@link getExternalCollaboratorCandidates}; one row per guest with the
 * member streams they are credited on.
 *
 * Host-independent, so every watch page shares one cache key. The client
 * requests it only while the picker panel is open.
 */
export async function getLiveGuestCandidates(): Promise<LiveGuestCandidate[]> {
  return readPublicData('external-collaborators', ['all-live'], fetchLiveGuestCandidates);
}

async function fetchLiveGuestCandidates(): Promise<LiveGuestCandidate[]> {
  const native = getNativeWebStore(createD1MultiViewStore);
  const db = native ? null : getDb();
  // `eligible` holds one row per (host, guest broadcast) that passes every
  // rule, including the host row's link to that exact broadcast when
  // external-live is on. The picked broadcast and its host list both come
  // from these rows, so a host still linked to an older broadcast of the
  // same guest is never reported for the new one.
  const rows = (native ? await native.guests(LIVE_GUEST_LIMIT) : await db!.execute(sql`
    WITH sc AS (
      SELECT c.external_streamer_id, c.external_youtube_stream_id, c.external_twitch_stream_id,
             s.id AS host_stream_id, ch.display_name AS host_name
      FROM stream s
      JOIN channel ch ON ch.id = s.channel_id
      JOIN stream_collaborator c ON c.stream_id = s.id
      WHERE s.status = 'live'
        AND ${sql.raw(visibleStreamWhere('s', 'ch'))}
        AND c.external_streamer_id IS NOT NULL
        AND c.review_status <> 'rejected'
    ), eligible AS (
      SELECT
        es_active.id                  AS "streamId",
        x.id                          AS "externalStreamerId",
        es_active.platform            AS "platform",
        es_active.platform_video_id   AS "platformVideoId",
        es_active.title               AS "title",
        es_active.thumbnail_url       AS "thumbnailUrl",
        es_active.status              AS "status",
        x.display_name                AS "displayName",
        x.raw_name                    AS "rawName",
        x.avatar_url                  AS "avatarUrl",
        ${externalSlotSql('x', sql`es_active.platform`, 'handle')} AS "platformHandle",
        COALESCE(es_active.actual_start_at, es_active.scheduled_start_at, es_active.created_at) AS anchor,
        sc.host_stream_id,
        sc.host_name
      FROM sc
      JOIN external_streamer x ON x.id = sc.external_streamer_id
      JOIN external_stream es_active ON es_active.external_streamer_id = x.id
      LEFT JOIN stream roster_dup
        ON roster_dup.platform = es_active.platform
       AND roster_dup.platform_video_id = es_active.platform_video_id
      WHERE x.review_status = 'approved'
        AND ${currentExternalBroadcastSql('es_active', 'x', 'sc')}
        AND es_active.status = 'live'
        AND roster_dup.id IS NULL
    ), picked AS (
      SELECT DISTINCT ON (e."externalStreamerId")
        e."streamId", e."externalStreamerId", e."platform", e."platformVideoId", e."title",
        e."thumbnailUrl", e."status", e."displayName", e."rawName", e."avatarUrl", e."platformHandle"
      FROM eligible e
      ORDER BY e."externalStreamerId", e.anchor DESC
    )
    SELECT picked.*,
      (SELECT jsonb_agg(DISTINCT jsonb_build_object('streamId', e.host_stream_id, 'displayName', e.host_name))
         FROM eligible e
        WHERE e."externalStreamerId" = picked."externalStreamerId"
          AND e."streamId" = picked."streamId") AS "hosts"
    FROM picked
    ORDER BY COALESCE(picked."displayName", picked."rawName")
    LIMIT ${LIVE_GUEST_LIMIT}
  `)) as Array<{
    streamId: string;
    externalStreamerId: string;
    platform: 'youtube' | 'twitch';
    platformVideoId: string;
    title: string | null;
    thumbnailUrl: string | null;
    status: 'live' | 'scheduled' | 'ended';
    displayName: string | null;
    rawName: string;
    avatarUrl: string | null;
    platformHandle: string | null;
    hosts: LiveGuestHost[] | null;
  }>;
  return rows.map((r) => ({
    streamId: r.streamId,
    ...(process.env.EXTERNAL_LIVE_PAGES_ENABLED === '1' ? { externalStreamerId: r.externalStreamerId } : {}),
    platform: r.platform,
    platformVideoId: r.platformVideoId,
    title: r.title ?? r.displayName ?? r.rawName,
    thumbnailUrl: r.thumbnailUrl,
    status: r.status,
    displayName: r.displayName || r.rawName,
    avatarUrl: r.avatarUrl,
    channelHandle: r.platformHandle,
    hosts: r.hosts ?? [],
  }));
}
