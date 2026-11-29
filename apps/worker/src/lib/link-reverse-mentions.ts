/**
 * Reverse-mention linker. The LLM classifier reads each stream's own
 * title + description and extracts collaborators mentioned IN THAT TEXT.
 * It can't see anything that other streams say about THIS host. So a
 * stream whose description is boilerplate-only (the talent didn't
 * re-write their per-stream copy) ends up with zero collaborator rows
 * even when multiple roster members are concurrently broadcasting a
 * collab and naming this host in their own descriptions.
 *
 * This sweep closes that gap. For each currently live + scheduled stream
 * S, we scan every other concurrent (±6h) stream's title+description for
 * S's host channel tokens. When a peer P mentions S's host, we insert a
 * `stream_collaborator` row on S pointing at P's channel — i.e. "P
 * mentions me, so chip P as my collab partner".
 *
 * Why this matters:
 *   - Watch page feat-strip: the chip strip on S's page now surfaces P
 *     via Source A directly (no special UI path needed).
 *   - Event grouping: the post-sweep `sweepCollabOverlapEvents` reads
 *     each stream's verified-collab graph; these new rows expand S's
 *     graph from `[S]` to `[S, P1, P2, …]`, which lets the sweep pair S
 *     with an existing event whose members include those mentioners.
 *   - Multi-view banner / popover: both already read the same chip
 *     sources, so they pick up the change automatically.
 *
 * Mention-only gate (no topic filter):
 *   A deliberate mention of another roster member's slug/handle/alias in
 *   a concurrent stream's description is a strong collab signal on its
 *   own. We don't require matching `topic_slug` because topic
 *   classification can lag the collab itself (the classifier hasn't run
 *   yet, or game-detection failed), which would cause this pass to miss
 *   the very streams it's designed to rescue.
 *
 * Idempotent:
 *   - Unique index on `(stream_id, raw_name)` plus ON CONFLICT DO NOTHING
 *     means repeated ticks don't re-insert. `raw_name` is set to the
 *     mentioner's display_name so the (stream_id, raw_name) tuple is
 *     stable across runs.
 *   - We DON'T touch rows the LLM wrote on its own — the conflict target
 *     only collides when an earlier reverse-mention pass already wrote
 *     the same pair, OR when the LLM happened to extract the mentioner
 *     by name on the host's (rare) non-empty description. Either way the
 *     existing row wins.
 *
 * Cost:
 *   O(n²) over live+scheduled streams, where n is typically <100. Each
 *   pair check is a constant-time set of substring scans; the whole pass
 *   runs in <100ms on a normal tick.
 */
import { sql } from 'drizzle-orm';
import {
  isAscii,
  SqlExecutor,
  and,
  channel,
  channelPlatformLink,
  chipTokenMatches,
  CO_BROADCAST_WINDOW_SECONDS,
  collabSizedEventSql,
  eq,
  eventChannelCountSql,
  hasRosterFooterPattern,
  isCollabAliasTokenEligible,
  streamCollaboratorSourceSql,
  isOrgChannelSlug,
  orgChannelSlugSqlList,
} from '@tsukimi/db';
import { log } from './log';
import { linkKnownExternalMentions } from './link-known-external-mentions';
import { recomputeEventTiming } from './group-events';
import type { WorkerDb } from '../lib/db';
import {isNativeReverseMentionStore,type NativeReverseMentionStore} from './reverse-mention-store';

export interface HostTokens {
  channelId: string;
  slug: string;
  displayName: string;
  /** Chip-quality tokens — see `tokenMatches` for the matching rules. */
  chipTokens: string[];
}

export interface LiveStreamRow {
  id: string;
  channelId: string;
  title: string;
  description: string | null;
  anchorEpoch: number;
  /** `stream_type:game_canonical` once classified, else null. */
  format?: string | null;
}

/** Beyond this gap two streams only share a session when they share a format. */
const SESSION_GAP_SECONDS = 30 * 60;
/** A host's simulcast POVs start within this gap of each other, as on the instant reviewer's `same_broadcast`. */
const SIMULCAST_GAP_SECONDS = 15 * 60;

/**
 * Whether two broadcasts in the co-broadcast window can be one session. A stream
 * not yet classified stays eligible: classification lags the collab it describes.
 */
function canShareSession(a: LiveStreamRow, b: LiveStreamRow): boolean {
  if (!a.format || !b.format || a.format === b.format) return true;
  return Math.abs(a.anchorEpoch - b.anchorEpoch) < SESSION_GAP_SECONDS;
}

/**
 * True if `haystack` contains `token` as a chip-quality match.
 *
 * Worker-facing name for `chipTokenMatches` in @tsukimi/db, which the web
 * app's Source C uses under its own name. Kept as an alias rather than a
 * rename so the existing worker call sites and tests read unchanged; the two
 * runtimes now share one implementation instead of two copies that could
 * drift.
 */
export const tokenMatches = chipTokenMatches;

function pushChip(out: string[], token: string): void {
  if (isAscii(token)) {
    if (token.length >= 4) out.push(token);
  } else {
    out.push(token);
  }
}

/**
 * Build the chip-quality token list for every approved roster channel.
 * Worker-side equivalent of `loadCollabLookup` in the web app — same
 * token model, no Next/`unstable_cache` wrapper.
 */
export async function loadHostTokens(dbi: WorkerDb | NativeReverseMentionStore): Promise<HostTokens[]> {
  if (isNativeReverseMentionStore(dbi)) return dbi.loadHostTokens();
  const rows = (await dbi
    .select({
      channelId: channel.id,
      slug: channel.slug,
      displayName: channel.displayName,
      aliases: channel.aliases,
      platform: channelPlatformLink.platform,
      platformChannelId: channelPlatformLink.platformChannelId,
      platformHandle: channelPlatformLink.platformHandle,
    })
    .from(channel)
    .leftJoin(channelPlatformLink, eq(channelPlatformLink.channelId, channel.id))
    .where(and(eq(channel.isActive, true), eq(channel.reviewStatus, 'approved')))) as Array<{
    channelId: string;
    slug: string;
    displayName: string;
    aliases: string[] | null;
    platform: string | null;
    platformChannelId: string | null;
    platformHandle: string | null;
  }>;

  return buildHostTokens(rows);
}

export function buildHostTokens(rows:ReadonlyArray<{
  channelId:string;slug:string;displayName:string;aliases:string[]|null;
  platform:string|null;platformChannelId:string|null;platformHandle:string|null;
}>):HostTokens[] {
  const byChannel = new Map<string, HostTokens>();
  for (const r of rows) {
    let entry = byChannel.get(r.channelId);
    if (!entry) {
      entry = {
        channelId: r.channelId,
        slug: r.slug,
        displayName: r.displayName,
        chipTokens: [],
      };
      pushChip(entry.chipTokens, r.slug.toLowerCase());
      for (const a of r.aliases ?? []) {
        const t = a.trim().toLowerCase();
        if (isCollabAliasTokenEligible(r.slug, t)) {
          pushChip(entry.chipTokens, t);
        }
      }
      byChannel.set(r.channelId, entry);
    }
    if (r.platform === 'youtube' && r.platformChannelId) {
      pushChip(entry.chipTokens, r.platformChannelId.toLowerCase());
    }
    if (r.platformHandle) {
      const h = r.platformHandle.toLowerCase();
      pushChip(entry.chipTokens, h);
      pushChip(entry.chipTokens, '@' + h);
    }
  }
  return Array.from(byChannel.values()).filter(
    (c) => c.chipTokens.length > 0 && !isOrgChannelSlug(c.slug),
  );
}

/**
 * Stable key for a reverse-mention (target stream, mentioner channel) pair.
 * That tuple — not (target stream, source stream) — is what a
 * `stream_collaborator` row can actually be matched back to: the row records
 * `matched_channel_id` and has no column for the source stream that produced
 * it. The `|` separator is safe because both halves are uuids.
 */
export function reverseMentionPairKey(
  targetStreamId: string,
  mentionerChannelId: string,
): string {
  return `${targetStreamId}|${mentionerChannelId}`;
}

/**
 * Decide which existing reverse-mention rows this pass may retract.
 *
 * A row is deletable ONLY when the pass re-decided its pair (`evaluated`) and
 * the current heuristic would not write it (`!intended`). Rows for pairs that
 * were never re-decided this pass are left alone — most importantly the ones
 * whose source broadcast has ENDED, which the live-only scan can no longer
 * see. Deleting those would retract legitimate collaborators the instant a
 * partner goes offline; see the `evaluatedPairs` declaration in
 * `linkReverseMentions` for the full failure mode.
 *
 * Pure + exported so the three-way `evaluated × intended` decision is unit
 * testable without a DB; the caller supplies the rows and the two sets.
 */
export function reverseMentionRowsToDelete(
  rows: ReadonlyArray<{ id: string; streamId: string; matchedChannelId: string }>,
  evaluated: ReadonlySet<string>,
  intended: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  for (const row of rows) {
    const key = reverseMentionPairKey(row.streamId, row.matchedChannelId);
    if (evaluated.has(key) && !intended.has(key)) out.push(row.id);
  }
  return out;
}

export interface ReverseMentionResult {
  /** Total live+scheduled streams examined this pass. */
  scanned: number;
  /**
   * True when the pass was skipped because the candidate-set digest matched
   * the previous pass — nothing this sweep reads has changed, so re-running
   * it could only reproduce the previous result. All counters are 0.
   */
  skipped?: boolean;
  /** New `stream_collaborator` rows inserted (excludes ON CONFLICT no-ops). */
  linked: number;
  /**
   * Reverse-mention rows DELETED this pass because the current heuristic
   * (post-`hasRosterFooterPattern` gate) no longer would have written
   * them. Scoped to (target stream, mentioner channel) pairs this pass
   * actually re-scanned — a pair whose source broadcast merely ended is NOT
   * retracted. See the reconcile-DELETE block in `linkReverseMentions` for
   * the safety constraints.
   */
  unlinked: number;
  /**
   * Orphan streams attached to an existing event because a concurrent
   * stream that's already in the event explicitly mentioned this host.
   * Lower threshold than the generic collab-overlap sweep (which needs
   * ≥2 shared channels) because reverse-mention by an event-member is a
   * strong, intentional signal on its own — but only into an OPEN,
   * COLLAB-sized event (`COLLAB_EVENT_MAX_CHANNELS`); attaches refused by
   * that gate are not counted here.
   */
  eventsAttached: number;
}

/**
 * WHERE clause of the candidate set, shared between the digest probe and the
 * full scan below so the two can never drift apart. Any column a candidate is
 * selected BY must be covered here; any column the scan READS must be covered
 * by the digest expression in `linkReverseMentions`.
 */
const CANDIDATE_WHERE = sql`
      s.status IN ('live', 'scheduled')
      AND s.is_hidden = false
      AND c.is_active = true
      AND c.review_status = 'approved'
      AND c.slug NOT IN ${sql.raw(orgChannelSlugSqlList())}`;

/**
 * Digest of the candidate set as of the last COMPLETED pass in this process.
 *
 * The sweep is pure repair over (id, status, anchor, title, description, format)
 * of the live+scheduled set — identical inputs can only reproduce the previous
 * pass's decisions. But every full pass ships every candidate's title and
 * description over the wire (~100KB at a typical 85-stream schedule), and at
 * the daemon's one-pass-per-3-min cadence that alone was ~50MB/day of
 * Supabase egress — the single largest steady-state item (measured
 * 2026-07-28), on passes that link 0 rows almost every time. So each pass
 * first asks Postgres for a ~40-byte md5 over exactly the columns the scan
 * reads, and only runs the full scan when the digest moved.
 *
 * Two freshness caveats, both deliberate:
 *   - Event membership is NOT in the digest, so an attach that becomes
 *     possible purely through event-state change (a partner getting grouped
 *     elsewhere) waits for the next text/anchor change — or for the next
 *     fresh process, since a new process (GH classify run, daemon restart)
 *     starts with no digest and always does a full first pass.
 *   - The digest is stored only after a pass COMPLETES, so a pass that threw
 *     halfway is retried in full on the next tick.
 */
let lastPassDigest: string | null = null;
const textCache = new Map<string, { hash: string; title: string; description: string | null }>();
let tokenCache: { until: number; tokens: HostTokens[] } | undefined;
// At most the historical 3-minute sweep's text allowance, with a finite burst.
const TEXT_BYTES = 96 * 1024;
let textAllowance = 3 * TEXT_BYTES;
let textRefilledAt = Date.now();
function reserveTextRead(): boolean {
  const now = Date.now();
  textAllowance = Math.min(3 * TEXT_BYTES, textAllowance + Math.max(0, now - textRefilledAt) * TEXT_BYTES / 180_000);
  textRefilledAt = now;
  if (textAllowance < TEXT_BYTES) return false;
  textAllowance -= TEXT_BYTES;
  return true;
}

/** Test seam — clears the skip-guard so each test starts with a full pass. */
export function resetReverseMentionDigest(): void {
  lastPassDigest = null;
  textCache.clear();
  tokenCache = undefined;
  textAllowance = 3 * TEXT_BYTES;
  textRefilledAt = Date.now();
}

/**
 * Sweep concurrent live+scheduled streams for reverse-mention pairs and
 * write implicit `stream_collaborator` rows. Safe to call repeatedly —
 * the unique constraint plus ON CONFLICT DO NOTHING handle idempotency.
 *
 * Per-tick caller: `classifyStreamsTick` after the per-stream loop, so the
 * downstream `sweepCollabOverlapEvents` can use the new rows to expand
 * graph_channels and pair previously-unpairable streams.
 */
export async function linkReverseMentions(dbi: WorkerDb | NativeReverseMentionStore): Promise<ReverseMentionResult> {
  if (isNativeReverseMentionStore(dbi)) return dbi.linkReverseMentions();
  // Skip-guard probe. The md5 covers every column the scan reads: status and
  // the anchor timestamp because they decide the ±PARTNER_WINDOW pairing (a
  // stream going live moves its anchor from scheduled_start_at to
  // actual_start_at without touching its text), title+description because
  // they are the match surface, and the id list itself because adds/removals
  // change the pair set. Deliberately NOT updated_at — concurrent_viewers
  // bumps it on every poll of a live stream, which would defeat the guard
  // exactly when the schedule is busiest.
  const digestRows = (await dbi.execute(sql`
    SELECT md5(coalesce(string_agg(
      md5(s.id::text || '|' || s.status::text || '|'
          || EXTRACT(EPOCH FROM COALESCE(s.actual_start_at, s.scheduled_start_at, s.created_at))::bigint::text
          || '|' || s.title || '|' || coalesce(s.description, '') || '|'
          || coalesce((SELECT cl.stream_type || ':' || coalesce(cl.game_canonical, '') FROM stream_classification cl WHERE cl.stream_id = s.id), '')),
      '' ORDER BY s.id), 'empty-candidate-set')) AS digest
    FROM stream s
    JOIN channel c ON c.id = s.channel_id
    WHERE ${CANDIDATE_WHERE}
  `)) as Array<{ digest: string }>;
  const digest = digestRows[0]?.digest ?? null;
  if (digest !== null && digest === lastPassDigest && tokenCache && tokenCache.until > Date.now()) {
    return { scanned: 0, skipped: true, linked: 0, unlinked: 0, eventsAttached: 0 };
  }

  if (!reserveTextRead())
    return { scanned: 0, skipped: true, linked: 0, unlinked: 0, eventsAttached: 0 };
  const known = JSON.stringify(Object.fromEntries([...textCache].map(([id, value]) => [id, value.hash])));
  const rows = (await dbi.execute(sql`
    WITH eligible AS (
      SELECT count(*) OVER()::integer AS candidate_count, s.status, s.scheduled_start_at,
        s.id, s.channel_id, c.slug AS host_slug, c.display_name AS host_name, s.title, s.description,
        md5(jsonb_build_array(s.title, s.description)::text) AS hash,
        EXTRACT(EPOCH FROM COALESCE(s.actual_start_at, s.scheduled_start_at, s.created_at))::bigint AS anchor,
        (SELECT cl.stream_type || ':' || coalesce(cl.game_canonical, '') FROM stream_classification cl WHERE cl.stream_id = s.id) AS format
      FROM stream s JOIN channel c ON c.id=s.channel_id
      WHERE ${CANDIDATE_WHERE}
    ), candidates AS (
      SELECT * FROM eligible
      WHERE octet_length(title)+octet_length(coalesce(description,''))<=${TEXT_BYTES}
      ORDER BY (status='live') DESC, scheduled_start_at NULLS FIRST, id
      LIMIT 250
    ), sized AS (
      SELECT *, sum(CASE WHEN (${known}::jsonb ->> id::text)=hash THEN 0
        ELSE octet_length(title)+octet_length(coalesce(description,'')) END)
        OVER (ORDER BY id) AS transfer_bytes FROM candidates
    )
    SELECT candidate_count AS "candidateCount", id, channel_id AS "channelId", host_slug AS "hostSlug", host_name AS "hostName", hash AS "textHash", anchor AS "anchorEpoch", format,
      CASE WHEN (${known}::jsonb ->> id::text)=hash OR transfer_bytes>${TEXT_BYTES} THEN NULL ELSE title END AS title,
      CASE WHEN (${known}::jsonb ->> id::text)=hash OR transfer_bytes>${TEXT_BYTES} THEN NULL ELSE description END AS description
    FROM sized
  `)) as Array<{ candidateCount: number; id: string; channelId: string; title: string | null;
    description: string | null; hostSlug?: string; hostName?: string; textHash?: string; anchorEpoch: string | number; format?: string | null }>;
  textAllowance += TEXT_BYTES - Buffer.byteLength(JSON.stringify(rows));
  let incomplete = false;
  const hydrated = rows.flatMap(row => {
    const old = textCache.get(row.id);
    if (row.title === null) {
      if (old && old.hash === row.textHash) return [{ ...row, ...old }];
      incomplete = true;
      return [];
    }
    if (row.textHash) textCache.set(row.id, { hash: row.textHash, title: row.title, description: row.description });
    return [{ ...row, title: row.title }];
  });
  const present = new Set(rows.map(row => row.id));
  for (const id of textCache.keys()) if (!present.has(id)) textCache.delete(id);
  // Never reconcile from a truncated text set. The next admitted pass resumes
  // missing text, while previously cached descriptions cost zero transfer bytes.
  if (incomplete)
    return { scanned: 0, skipped: true, linked: 0, unlinked: 0, eventsAttached: 0 };

  // Count includes oversized/row-limited candidates. Missing evidence must never
  // authorize destructive reconciliation; positive matches remain bounded.
  // Coverage is measured in the same SQL snapshot as the returned candidates.
  const completeCoverage = rows.every(row => row.candidateCount === rows.length);
  const externalLinked = await linkKnownExternalMentions(dbi, hydrated);
  if (rows.length < 2) {
    if (!tokenCache || tokenCache.until <= Date.now())
      tokenCache = { tokens: [], until: Date.now() + 300_000 };
    // A <2-row pass is complete by definition — nothing to pair. Store the
    // digest so quiet hours don't re-fetch an empty-ish set every 3 minutes.
    lastPassDigest = digest;
    return { scanned: rows.length, linked: externalLinked, unlinked: 0, eventsAttached: 0 };
  }

  const streams: LiveStreamRow[] = hydrated.map((r) => ({
    id: r.id,
    channelId: r.channelId,
    title: r.title,
    description: r.description,
    anchorEpoch: Number(r.anchorEpoch),
    format: r.format ?? null,
  }));

  // Map each stream id → its current event id (NULL if not grouped) so
  // the inner loop can check membership without a per-pair DB round
  // trip. Re-loaded once per pass; mutated when we attach targets below.
  const eventByStream = await loadStreamEventMap(
    dbi,
    streams.map((s) => s.id),
  );

  if (!tokenCache || tokenCache.until <= Date.now() ||
      streams.some(s => !tokenCache!.tokens.some(t => t.channelId === s.channelId)))
    tokenCache = { tokens: await loadHostTokens(dbi), until: Date.now() + 300_000 };
  const tokens = tokenCache.tokens;
  const {actions,evaluatedPairs,intendedPairs,evaluatedTargetIds,evaluatedChannelIds}=planReverseMentionPairs(streams,tokens);
  let linked = externalLinked;
  let eventsAttached = 0;
  for (const {target,source,mentioner,hostTokens,writeTarget} of actions) {
      // A channel mention cannot choose the host's NEXT broadcast when this
      // event already contains another broadcast from that host. Check live
      // rows inside both writes;
      // the per-pass event map can be stale after a reviewer correction.
      const broadcastGuard = (sourceId: string, targetId: string, targetChannel: string) => sql`NOT EXISTS (
          SELECT 1 FROM stream_event_stream source_member
          JOIN stream_event source_event ON source_event.id = source_member.event_id
          JOIN stream_event_stream sibling_member ON sibling_member.event_id = source_event.id
          JOIN stream sibling ON sibling.id = sibling_member.stream_id
          WHERE source_member.stream_id = ${sourceId}::uuid
            AND source_event.ends_at IS NULL
            AND sibling.channel_id = ${targetChannel}::uuid
            AND sibling.id <> ${targetId}::uuid
            AND NOT EXISTS (
              SELECT 1 FROM stream_event_stream target_member
              WHERE target_member.stream_id = ${targetId}::uuid
                AND target_member.event_id = source_event.id
            )
        )`;
      // Both broadcasts must be eligible, regardless of which description
      // supplied the mention. The opposite iteration cannot evade either gate.
      const sameBroadcast = sql`${broadcastGuard(source.id, target.id, target.channelId)}
        AND ${broadcastGuard(target.id, source.id, source.channelId)}`;

      try {
        // raw_name = mentioner's display_name so the (stream_id, raw_name)
        // unique tuple stays stable across passes. confidence=1.0 +
        // review_status='approved' because both sides are roster members
        // and a concurrent mention is a strong, intentional signal.
        // source stamps this row as reverse-mention-lane so the reconcile
        // below and the cleanup passes can select this lane by provenance
        // instead of re-deriving it from the column signature.
        // An existing identity link wins under any raw spelling/status: never
        // manufacture a second approved row around a pending/rejected one.
        const inserted = (await dbi.execute(sql`
          INSERT INTO stream_collaborator
            (stream_id, raw_name, matched_channel_id, match_score, confidence, review_status, source)
          SELECT pair.stream_id, pair.name, pair.channel_id, NULL, 1.0, 'approved', 'reverse_mention'
          FROM (VALUES
            (${target.id}::uuid, ${mentioner.displayName}, ${source.channelId}::uuid, ${writeTarget}),
            (${source.id}::uuid, ${hostTokens.displayName}, ${target.channelId}::uuid, true)
          ) AS pair(stream_id, name, channel_id, should_write)
          WHERE pair.should_write AND ${sameBroadcast}
            AND NOT EXISTS (
              SELECT 1 FROM stream_collaborator known
              WHERE known.stream_id = pair.stream_id
                AND known.matched_channel_id = pair.channel_id
            )
          ON CONFLICT (stream_id, raw_name) DO NOTHING
          RETURNING id
        `)) as Array<{ id: string }>;
        linked += inserted.length;
      } catch (err) {
        log.warn('link-reverse-mentions: insert failed', {
          targetStreamId: target.id,
          mentionerChannelId: source.channelId,
          error: String(err),
        });
        continue;
      }

      // Preserve channel-level deduplication for target event attachment,
      // after recording and writing this broadcast's reciprocal relationship.
      if (!writeTarget) continue;

      // Event-attachment piggyback. The generic `attachOrphansToExistingEvents`
      // sweep requires ≥2 shared collaborator channels — too high a bar for
      // a boilerplate-description host whose teammates can each only generate
      // ONE reverse-mention edge into the host's graph. Compensate here:
      // when the mentioner already belongs to an event, attach this orphan
      // target to the SAME event on the strength of this single explicit
      // mention.
      //
      // A threshold of 1 is only defensible for a COLLAB-sized destination.
      // In a large co-participation event (tournament, server, hashtag
      // festival) membership is not a collaboration signal at all — two
      // members may be on opposing teams — so a single mention by one
      // participant says nothing about the other 30. Worse, this path is
      // self-feeding: membership is permanent here (one event per stream via
      // the `stream_event_stream` PK, and no DELETE exists), so every attach
      // grows the event and widens the set of mentioners that can pull the
      // next orphan in. That is precisely how the #RemiaAotsuki hashtag event
      // reached 655 streams / 31 channels in production. Gate on
      // COLLAB_EVENT_MAX_CHANNELS, the same line `attachReverseNamedOrphans`
      // draws in group-events.ts.
      //
      // The gate is evaluated INSIDE the INSERT rather than off the map so it
      // re-reads the live size on every attach — attaches earlier in this same
      // pass count against it — and so `ends_at IS NULL` is re-asserted
      // atomically. The size is measured pre-insert (a 6-channel event may end
      // up at 7), matching the CTE gate in group-events.ts; the point is to
      // refuse events that are already unmistakably co-participation, not to
      // enforce an exact ceiling.
      const sourceEvent = eventByStream.get(source.id);
      const targetEvent = eventByStream.get(target.id);
      if (sourceEvent && !targetEvent) {
        try {
          const attached = (await dbi.execute(sql`
            INSERT INTO stream_event_stream (event_id, stream_id, added_reason)
            SELECT e.id, ${target.id}::uuid, ${'reverse_mention:' + mentioner.slug}
            FROM stream_event e
            WHERE e.id = ${sourceEvent}::uuid
              AND e.ends_at IS NULL
              AND ${collabSizedEventSql(eventChannelCountSql(sql`e.id`))}
              AND ${sameBroadcast}
              -- A rejected duplicate may coexist with a deliberately kept
              -- approved LLM row. Trust that approved survivor, while a lone
              -- rejected/pending link cannot authorize any attachment.
              AND EXISTS (
                SELECT 1 FROM stream_collaborator approved
                WHERE approved.stream_id = ${target.id}::uuid
                  AND approved.matched_channel_id = ${source.channelId}::uuid
                  AND approved.review_status = 'approved'
                ORDER BY approved.id LIMIT 1 FOR SHARE
              )
              AND EXISTS (
                SELECT 1 FROM stream_event_stream source_member
                WHERE source_member.stream_id = ${source.id}::uuid
                  AND source_member.event_id = e.id
                FOR SHARE
              )
            ON CONFLICT (stream_id) DO NOTHING
            RETURNING stream_id AS "streamId"
          `)) as Array<{ streamId: string }>;
          // Zero rows means the gate refused (event too large / already
          // closed) or the target was grouped concurrently — either way the
          // event's timing is unchanged and the target is not a member, so
          // neither the recompute nor the memo update may run.
          if (attached.length > 0) {
            await recomputeEventTiming(dbi, sourceEvent);
            eventByStream.set(target.id, sourceEvent);
            eventsAttached += 1;
          }
        } catch (err) {
          log.warn('link-reverse-mentions: event attach failed', {
            targetStreamId: target.id,
            mentionerChannelId: source.channelId,
            eventId: sourceEvent,
            error: String(err),
          });
        }
      }
  }

  // Reconcile-DELETE for previously-written rows the current heuristic
  // would no longer write. Scoped to the pairs this pass actually re-decided
  // (`evaluatedPairs`), NOT to "both endpoints appear somewhere in the live
  // set" — see the two-set rationale where `evaluatedPairs` is declared. Rows
  // whose source broadcast has ended are simply not re-decided and stay put;
  // a dedicated backfill (cleanup-phantom-collabs.ts) is what reconciles
  // those.
  //
  // Signature gate (load-bearing): `match_score IS NULL` uniquely picks
  // out reverse-mention writes. The LLM/trigram path
  // (link-collaborators.ts) always populates `match.score` when it sets
  // `matched_channel_id` (the discriminated union types `score: number`
  // as required), so the only way `matched_channel_id IS NOT NULL AND
  // match_score IS NULL` co-exist is via this file's INSERT. The
  // `raw_name = channel.display_name` clause further excludes
  // admin-approved rows where an operator promoted a pending LLM row to
  // approved without backfilling match_score — those still carry the
  // LLM's literal extracted text in raw_name (e.g. "Toto", "なずな"),
  // which won't equal the canonical channel.display_name.
  let unlinked = 0;
  const toDelete: string[] = [];
  if (completeCoverage && evaluatedPairs.size > 0) {
    // The two IN lists are only a coarse pre-filter to keep the scan narrow —
    // the authoritative test is the exact pair membership applied in JS below,
    // because a (stream, channel) pair can be live on both endpoints without
    // this pass having re-decided it.
    //
    // Drizzle's postgres-js binding can't infer the element type when a JS
    // array is passed into a `::uuid[]` cast — Postgres reports the literal
    // "cannot cast type record to uuid[]". Use `sql.join` + `IN (…)`, the
    // pattern `loadStreamEventMap` already uses for the same shape.
    const targetIdList = sql.join(
      Array.from(evaluatedTargetIds).map((id) => sql`${id}::uuid`),
      sql`, `,
    );
    const channelIdList = sql.join(
      Array.from(evaluatedChannelIds).map((id) => sql`${id}::uuid`),
      sql`, `,
    );
    const existingRows = (await dbi.execute(sql`
      SELECT sc.id, sc.stream_id AS "streamId", sc.matched_channel_id AS "matchedChannelId"
      FROM stream_collaborator sc
      JOIN channel c ON c.id = sc.matched_channel_id
      WHERE sc.stream_id IN (${targetIdList})
        AND sc.matched_channel_id IN (${channelIdList})
        AND ${sql.raw(streamCollaboratorSourceSql('reverse_mention'))}
    `)) as Array<{ id: string; streamId: string; matchedChannelId: string }>;

    toDelete.push(
      ...reverseMentionRowsToDelete(existingRows, evaluatedPairs, intendedPairs),
    );
  }

  if (toDelete.length > 0) {
    const toDeleteList = sql.join(
      toDelete.map((id) => sql`${id}::uuid`),
      sql`, `,
    );
    const deleted = (await dbi.execute(sql`
      DELETE FROM stream_collaborator sc
      USING channel c
      WHERE sc.id IN (${toDeleteList})
        AND c.id = sc.matched_channel_id
        AND ${sql.raw(streamCollaboratorSourceSql('reverse_mention'))}
      RETURNING sc.id
    `)) as Array<{ id: string }>;
    unlinked = deleted.length;
  }

  // Only now — with the pass fully applied — may the skip-guard arm. The
  // digest is the one from the probe at the top of this pass; if the set
  // changed in between, the next probe simply misses and re-scans, which
  // errs on the side of a redundant pass, never a missed one.
  lastPassDigest = digest;

  log.info('link-reverse-mentions: done', {
    scanned: streams.length,
    linked,
    unlinked,
    eventsAttached,
  });
  return { scanned: streams.length, linked, unlinked, eventsAttached };
}

/**
 * Bulk fetch each stream's current OPEN event (if any). Returns a map keyed
 * by stream id; missing entries mean "ungrouped, or grouped into an already-
 * closed event". Cheap PK lookup — `stream_event_stream` has a unique
 * constraint on stream_id.
 *
 * The `stream_event` join with `ends_at IS NULL` matters because this map is
 * what decides the event-attach piggyback below: without it a mentioner whose
 * event has already been closed out would still donate that event id, and the
 * linker would revive a finished event by bolting a fresh stream onto it. Every
 * other event-chaining path in the worker (`attachReverseNamedOrphans` and the
 * collab-overlap sweep in group-events.ts) already restricts itself to open
 * events; this one was the odd one out.
 *
 * Note the map is ALSO read for the target side, where it answers "is this
 * stream already grouped?". Filtering to open events makes a target sitting in
 * a closed event look ungrouped — harmless, because `stream_event_stream` has
 * one row per stream and the attach INSERT is `ON CONFLICT (stream_id) DO
 * NOTHING`, so such a target can never actually be moved.
 */
async function loadStreamEventMap(
  dbi: SqlExecutor,
  streamIds: string[],
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (streamIds.length === 0) return result;
  const idList = sql.join(
    streamIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const rows = (await dbi.execute(sql`
    SELECT ses.stream_id AS "streamId", ses.event_id AS "eventId"
    FROM stream_event_stream ses
    JOIN stream_event e ON e.id = ses.event_id
    WHERE ses.stream_id IN (${idList})
      AND e.ends_at IS NULL
  `)) as Array<{ streamId: string; eventId: string }>;
  for (const r of rows) result.set(r.streamId, r.eventId);
  return result;
}


/** Shared immutable matching/intent plan. Storage may batch the ordered
 * actions, but footer, token, broadcast-window and deletion-pair policy remain
 * identical across PostgreSQL and D1. Event/reviewer guards stay at the write. */
export function planReverseMentionPairs(streams:LiveStreamRow[],tokens:HostTokens[]) {
  const tokensByChannel = new Map<string, HostTokens>();
  for (const t of tokens) tokensByChannel.set(t.channelId, t);

  // Pre-build each source stream's lowercased haystack ONCE — quadratic
  // pair scan would otherwise re-lowercase the same string n times per
  // target. Same memo for the partner channel display name (it's the
  // raw_name we write).
  const haystacks = new Map<string, string>();
  const titleHaystacks = new Map<string, string>();
  const rosterFooterSources = new Set<string>();
  for (const s of streams) {
    haystacks.set(s.id, `${s.title}\n${s.description ?? ''}`.toLowerCase());
    titleHaystacks.set(s.id, s.title.toLowerCase());
    // A description naming ≥3 distinct OTHER roster talents is the
    // signature of a team-roster footer (see `hasRosterFooterPattern`).
    // Matches landing in such a description are ambiguous — they could be
    // the footer firing, not an intentional collab mention. We downgrade
    // those sources to title-only matching below.
    if (
      s.description &&
      hasRosterFooterPattern(s.description, s.channelId, tokensByChannel)
    ) {
      rosterFooterSources.add(s.id);
    }
  }

  // Reconcile previously-written reverse-mention rows against the current
  // heuristic. The roster-footer gate above changes which (target, source)
  // pairs the linker WOULD write today; without this DELETE, previously-
  // written phantoms persist forever (ON CONFLICT DO NOTHING never
  // overwrites).
  //
  // Two sets, not one. `intendedPairs` is what the current heuristic WOULD
  // write; `evaluatedPairs` is every pair this pass actually re-decided —
  // i.e. a concurrent source stream from that channel was in the scan set and
  // its text was scanned against this host's tokens. A row may only be
  // retracted when it is in `evaluatedPairs` and NOT in `intendedPairs`:
  // "we looked again, and today we would not write this".
  //
  // Keying the deletable set on the SOURCE STREAM rather than the source
  // CHANNEL is load-bearing. This pass only scans `status IN ('live',
  // 'scheduled')`, so a partner's ended broadcast is invisible to it — but
  // the partner's channel stays in the scan set essentially forever, because
  // free-chat placeholder rooms sit at 'scheduled' permanently (see
  // FREE_CHAT_SLUG in packages/db/src/topic.ts). A channel-scoped delete
  // therefore reads "the partner's stream is no longer live" as "the pair no
  // longer matches" and retracts a perfectly good row the moment the partner
  // ends — the "feat." chip vanishes from the still-live host's page
  // mid-broadcast, the edge drops out of collab-overlap grouping, and once
  // the host ends too the pair is unreachable by this (live-only) path
  // forever.
  const intendedPairs = new Set<string>();
  const evaluatedPairs = new Set<string>();
  // Endpoint projections of `evaluatedPairs`, collected as we go so the
  // reconcile query can pre-filter on them without re-parsing pair keys.
  const evaluatedTargetIds = new Set<string>();
  const evaluatedChannelIds = new Set<string>();

  const matches: Array<{target:LiveStreamRow;source:LiveStreamRow;mentioner:HostTokens;hostTokens:HostTokens}> = [];
  // The start of the closest session each source's mention can mean, per mentioned host.
  const nearest = new Map<string, number>();
  for (const target of streams) {
    const hostTokens = tokensByChannel.get(target.channelId);
    if (!hostTokens || hostTokens.chipTokens.length === 0) continue;

    for (const source of streams) {
      if (source.id === target.id) continue;
      if (source.channelId === target.channelId) continue;

      if (
        Math.abs(source.anchorEpoch - target.anchorEpoch) > CO_BROADCAST_WINDOW_SECONDS
      ) {
        continue;
      }

      // Resolved before the text scan (not after it, where it used to sit)
      // so the pair is only marked "re-decided" when we could genuinely have
      // written it: a source channel that has since dropped off the roster
      // has no tokens and no display_name to key `raw_name` on, so its
      // existing rows must be left alone rather than retracted as unmatched.
      const mentioner = tokensByChannel.get(source.channelId);
      if (!mentioner) continue;

      // When the source's description carries a team-roster footer
      // (typical for VSpo sub-unit members — Toto's LVG block, IBG, CRG,
      // etc.), restrict the match surface to the title alone. The footer
      // mentions teammates' handles in EVERY description regardless of
      // co-stream, and treating those as a reverse-mention signal chips
      // them onto each other's solo streams. Titles, by contrast, are
      // short and reflect what the stream is actually about — a real
      // collab names participants there.
      const useTitleOnly = rosterFooterSources.has(source.id);
      const haystack = useTitleOnly
        ? titleHaystacks.get(source.id)
        : haystacks.get(source.id);
      if (!haystack) continue;

      // The token scan is about to run against a concurrent source stream we
      // can actually see, so from here the pair counts as re-decided and its
      // existing row (if any) becomes eligible for the reconcile-DELETE below.
      const pairKey = reverseMentionPairKey(target.id, source.channelId);
      evaluatedPairs.add(pairKey);
      evaluatedPairs.add(reverseMentionPairKey(source.id, target.channelId));
      evaluatedTargetIds.add(target.id);
      evaluatedTargetIds.add(source.id);
      evaluatedChannelIds.add(source.channelId);
      evaluatedChannelIds.add(target.channelId);

      const matched = hostTokens.chipTokens.some((tok) => tokenMatches(haystack, tok));
      if (!matched) continue;
      // The source's own text names this host, so the source's own row stands
      // even when this broadcast is not the one it meant: that one may have
      // ended and left the scan set.
      intendedPairs.add(reverseMentionPairKey(source.id, target.channelId));
      if (!canShareSession(source, target)) continue;

      matches.push({target,source,mentioner,hostTokens});
      const session = `${source.id}|${target.channelId}`;
      const best = nearest.get(session);
      const gap = Math.abs(source.anchorEpoch - target.anchorEpoch);
      const bestGap = best === undefined ? Infinity : Math.abs(source.anchorEpoch - best);
      // A tie goes to the earlier start, so the plan never depends on row order.
      if (gap < bestGap || (gap === bestGap && target.anchorEpoch < best!)) nearest.set(session, target.anchorEpoch);
    }
  }

  // A mention names a person, not a broadcast. On a day of back-to-back
  // sessions the host has several streams in the window, so the mention only
  // means the closest one, plus any POV starting with it. Pairs dropped here
  // stay evaluated, which lets the reconcile retract a row an earlier pass
  // wrote on that broadcast.
  const actions: Array<{target:LiveStreamRow;source:LiveStreamRow;mentioner:HostTokens;hostTokens:HostTokens;writeTarget:boolean}> = [];
  // Deduplicate target-side writes only. Every source broadcast still needs
  // its own reciprocal intent, even when another stream shares its channel.
  const insertedMentioners = new Set<string>();
  for (const {target,source,mentioner,hostTokens} of matches) {
    if (Math.abs(target.anchorEpoch - nearest.get(`${source.id}|${target.channelId}`)!) > SIMULCAST_GAP_SECONDS) continue;
    const writerKey = `${target.id}|${source.channelId}`;
    const writeTarget = !insertedMentioners.has(writerKey);
    insertedMentioners.add(writerKey);
    intendedPairs.add(reverseMentionPairKey(target.id, source.channelId));
    actions.push({target,source,mentioner,hostTokens,writeTarget});
  }
  return {actions,evaluatedPairs,intendedPairs,evaluatedTargetIds,evaluatedChannelIds};
}
