/**
 * One-shot cleanup CLI: walk every regex-source `stream_collaborator` row
 * and delete the ones the new credit-section filter would have rejected.
 *
 * Background: before PR #336 the regex extractor captured every
 * youtube.com/@... URL + bare @-handle in a description, with no notion
 * of which section of the description it lived in. VTuber descriptions
 * routinely list BGM providers / illustrators / Live2D riggers in a
 * 🌙使用させていただいてる素材-style block, and those URLs ended up as
 * `stream_collaborator` rows pointing at non-collaborator
 * `external_streamer` records (BGM creators, art accounts, etc).
 *
 * The fix in `apps/worker/src/lib/extract-external-streamers.ts` clips
 * captures inside a credits-section lookback window, but it only affects
 * future classifications. The ~2272 historical regex-source rows still
 * include the phantoms.
 *
 * Audit shape:
 *   - SELECT all regex-source `stream_collaborator` rows joined with
 *     their parent `stream` (title + description) and the host `channel`
 *     (slug + display_name → HostContext).
 *   - Re-run `extractExternalStreamers` on `${title}\n${description}`
 *     with an EMPTY roster + the original host context. The empty roster
 *     is deliberate: roster membership may have changed since the row
 *     was created, so we don't want the roster filter to flip a phantom
 *     into a non-phantom (or vice-versa). Host context still applies —
 *     filtering a host's own sub-account is the correct retroactive
 *     behaviour.
 *   - If the row's `raw_name` is NOT in the extractor's result, the new
 *     filter would have dropped it → mark phantom → delete.
 *
 * Regex-source rows are identified by FOUR discriminators applied
 * together — no single one isolates the regex lane cleanly:
 *
 *   1. `external_streamer_id IS NOT NULL` — rules out the roster-link
 *      lane, which sets `channel_id` instead.
 *   2. `match_score IS NULL` — the LLM-source external trigram lane in
 *      `link-collaborators.ts` always populates a numeric score, but
 *      OLDER LLM-source rows (pre-dating the `match_score` column being
 *      always populated) still carry `match_score IS NULL`. So this
 *      alone admits ancient LLM rows as false candidates.
 *   3. `confidence = 1` — the regex pass in `classify-streams.ts`
 *      hardcodes 1.0, but the LLM also emits 1.0 occasionally for
 *      high-confidence extractions, so this alone is also insufficient.
 *   4. `raw_name` regex match for the URL/handle shape the extractor
 *      could produce — `^(UC[A-Za-z0-9_-]{20,24}|[A-Za-z0-9._-]{3,30})$`,
 *      mirroring the legacy `UC` channel id form and the handle
 *      character class shared across the `/c/`, `/user/`, `/@`, and
 *      bare-`@` patterns in `extract-external-streamers.ts`. This is
 *      the load-bearing filter: LLM-source rows commonly have Japanese
 *      display names (e.g. `ゆいぴ`, `白雪レイド`), names with spaces,
 *      or punctuation outside `._-` — none of which the regex extractor
 *      could ever produce. Postgres `~` is case-sensitive, which is
 *      exactly what we want (the regex extractor's character classes
 *      are case-sensitive too).
 *
 * Without clause 4 a dry-run against prod surfaced ~793 "phantoms" that
 * included ~2 approved-status false positives — real LLM-extracted
 * co-hosts whose `raw_name` was Japanese / pulled from a stream title.
 *
 * Flags:
 *   --dry-run        report counts only, no deletes
 *   --limit <N>      audit only the first N regex-source rows (testing)
 *   --reverse-mentions
 *                    run the SECOND, independent pass instead of the
 *                    regex-extractor audit above. See below.
 *
 * Invoked manually after the worker redeploys with the new extractor —
 * not added to the serve/poll loop.
 *
 * ---------------------------------------------------------------------------
 * Second pass: ended-stream reverse-mention phantoms (`--reverse-mentions`)
 * ---------------------------------------------------------------------------
 *
 * `link-reverse-mentions.ts` writes implicit `stream_collaborator` rows when
 * a concurrent roster member's title/description mentions THIS host. PR-era
 * fix added the `hasRosterFooterPattern` gate: when the mentioner's
 * description is a permanent team-roster footer (Toto's LVG block lists
 * Nazuna/Sumire/Uruha in EVERY description), the linker downgrades that
 * source to title-only matching so the boilerplate footer doesn't chip
 * teammates onto each other's solo streams.
 *
 * The live linker also has a reconcile-DELETE that removes previously-written
 * rows the gate would no longer create — but it is LIVE-SCOPED
 * (`stream_id IN <live set> AND matched_channel_id IN <live set>`). Once a
 * phantom's target stream ENDS it falls out of the live set and can never be
 * reconciled. ~19 such rows sit on ended, classified streams and still chip
 * the wrong talent (e.g. Toto chipped onto Nazuna's solo 雀魂 stream).
 *
 * This pass closes that gap WITHOUT touching the live path. It selects
 * reverse-mention rows on ENDED streams via the SAME signature the live
 * reconcile uses:
 *
 *     external_streamer_id IS NULL      (reverse-mention rows set
 *                                        matched_channel_id, not external)
 *     matched_channel_id IS NOT NULL
 *     match_score IS NULL               (uniquely the reverse-mention INSERT;
 *                                        the LLM/trigram lane always sets a
 *                                        numeric score alongside
 *                                        matched_channel_id)
 *     confidence = 1.0
 *     review_status = 'approved'
 *     raw_name = <matched channel>.display_name  (excludes operator-promoted
 *                                        LLM rows that keep the literal
 *                                        extracted text in raw_name)
 *
 * For each candidate it re-runs the live linker's exact per-pair decision —
 * `hasRosterFooterPattern` + the title-only fallback + `tokenMatches`,
 * imported directly from `link-reverse-mentions.ts` (NOT reinvented) — over
 * the concurrent (±`CO_BROADCAST_WINDOW_SECONDS`) source streams broadcast by the
 * matched channel. A row is a phantom and gets deleted ONLY when NO
 * concurrent source stream still matches under today's gate, i.e. the live
 * linker would no longer write it. Legitimate reverse-mention links whose
 * source still mentions the host in its title (e.g. the 紡木こかげ #ぶいすぽGG
 * multi-stream links) survive untouched.
 */
import { sql, streamCollaboratorSourceSql } from '@tsukimi/db';
import { db } from '../lib/db';
import { log } from '../lib/log';
import {
  extractExternalStreamers,
  type HostContext,
} from '../lib/extract-external-streamers';
import { CO_BROADCAST_WINDOW_SECONDS, hasRosterFooterPattern } from '@tsukimi/db';
import { loadHostTokens, tokenMatches, type HostTokens } from '../lib/link-reverse-mentions';
import { assertPhantomCleanupStore, type PhantomCleanupStore, type RegexLaneCandidate } from '../lib/commands/phantom-cleanup-store';

/**
 * Row shape produced by the audit query. Kept as a plain interface so the
 * pure `findPhantomRows` helper below stays decoupled from the database.
 */
export interface AuditRow {
  id: string;
  stream_id: string;
  raw_name: string;
  review_status: 'pending' | 'approved' | 'rejected';
  title: string;
  description: string;
  host: HostContext;
}

/**
 * Pure audit logic. Returns the ids of rows whose `raw_name` the new
 * extractor would NOT produce — i.e. phantoms the credit-section filter
 * (or any other new filtering rule) now rejects.
 *
 * Roster handles are intentionally empty: see the file header. Host
 * context IS forwarded so a host's own sub-account remains filtered
 * retroactively.
 *
 * Matching is case-insensitive on `raw_name` to handle the
 * `external_streamer.platform_handle` index (`lower(handle)`) — the
 * extractor returns the captured `rawName` in its original case but
 * we normalise both sides before comparing.
 */
export function findPhantomRows(rows: AuditRow[]): string[] {
  const phantomIds: string[] = [];
  for (const row of rows) {
    const haystack = `${row.title}\n${row.description}`;
    const extracted = extractExternalStreamers(haystack, [], row.host);
    const expected = row.raw_name.toLowerCase();
    const present = extracted.some((e) => e.rawName.toLowerCase() === expected);
    if (!present) phantomIds.push(row.id);
  }
  return phantomIds;
}

interface Args {
  dryRun: boolean;
  limit: number | null;
  reverseMentions: boolean;
}

function parseArgs(argv: string[]): Args {
  let dryRun = false;
  let limit: number | null = null;
  let reverseMentions = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--reverse-mentions') {
      reverseMentions = true;
    } else if (arg === '--limit') {
      const next = argv[i + 1];
      const n = next ? Number(next) : NaN;
      if (!Number.isInteger(n) || n <= 0) {
        throw new Error(`Invalid --limit value: ${next}`);
      }
      limit = n;
      i++;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { dryRun, limit, reverseMentions };
}

/**
 * DB delete batch size. The cleanup might delete a few hundred rows out
 * of the ~2272 regex-source candidates; chunking the IN-clause keeps
 * each statement well below pgbouncer's parameter-limit ceiling.
 */
const DELETE_BATCH_SIZE = 500;

interface CleanupSummary {
  total_audited: number;
  phantoms_found: number;
  deleted: number;
  dry_run: boolean;
  by_review_status: {
    pending: number;
    approved: number;
    rejected: number;
  };
}

interface CleanupArgs {
  signal: AbortSignal;
  dryRun: boolean;
  limit: number | null;
}

/**
 * DB-backed entry point. Pulls regex-source rows, runs `findPhantomRows`
 * over them in memory, then deletes the phantoms in chunked batches (or
 * skips deletion when `dryRun`). Returns a summary suitable for the
 * final JSON log line.
 */
export async function runCleanupPhantomCollabs(
  args: CleanupArgs,
): Promise<CleanupSummary> {
  const dbi = db();

  // Regex-source rows live in stream_collaborator with FOUR conditions
  // (see file header for why no single discriminator is enough):
  //   external_streamer_id IS NOT NULL  (rules out roster-link rows)
  //   match_score IS NULL               (rules out modern LLM-external rows)
  //   confidence = 1                    (regex extractor hardcodes 1.0)
  //   raw_name ~ '...'                  (URL/handle shape only — drops the
  //                                      ancient LLM-source rows that have
  //                                      both match_score NULL and
  //                                      confidence = 1 but carry Japanese
  //                                      display names the regex extractor
  //                                      cannot produce)
  //
  // Ordered oldest-first so a `--limit` run gives reproducible audit
  // results across re-runs.
  const limitClause = args.limit !== null ? sql`LIMIT ${args.limit}` : sql``;
  const rows = (await dbi.execute(sql`
    SELECT
      sc.id AS id,
      sc.stream_id AS stream_id,
      sc.raw_name AS raw_name,
      sc.review_status AS review_status,
      s.title AS title,
      COALESCE(s.description, '') AS description,
      c.slug AS host_slug,
      c.display_name AS host_display_name
    FROM stream_collaborator sc
    INNER JOIN stream s ON s.id = sc.stream_id
    INNER JOIN channel c ON c.id = s.channel_id
    WHERE ${sql.raw(streamCollaboratorSourceSql('regex'))}
    ORDER BY sc.created_at ASC
    ${limitClause}
  `)) as Array<{
    id: string;
    stream_id: string;
    raw_name: string;
    review_status: 'pending' | 'approved' | 'rejected';
    title: string;
    description: string;
    host_slug: string;
    host_display_name: string | null;
  }>;

  log.info('cleanup-phantom-collabs: starting', {
    candidates: rows.length,
    dryRun: args.dryRun,
    limit: args.limit,
  });

  const auditRows: AuditRow[] = rows.map((r) => ({
    id: r.id,
    stream_id: r.stream_id,
    raw_name: r.raw_name,
    review_status: r.review_status,
    title: r.title,
    description: r.description,
    host: {
      slug: r.host_slug,
      extraTokens: r.host_display_name ? [r.host_display_name] : null,
    },
  }));

  // Index rows by id so the per-phantom log line below can pull the
  // original raw_name + review_status without a second pass.
  const rowsById = new Map(auditRows.map((r) => [r.id, r] as const));

  // Pure audit pass. Phantoms are rows whose raw_name the new extractor
  // wouldn't surface.
  const phantomIds = findPhantomRows(auditRows);

  const byReviewStatus: CleanupSummary['by_review_status'] = {
    pending: 0,
    approved: 0,
    rejected: 0,
  };
  for (const id of phantomIds) {
    const row = rowsById.get(id);
    if (!row) continue;
    byReviewStatus[row.review_status] += 1;
    // Per-row log so a dry-run is reviewable line-by-line. Includes
    // stream_id (so the operator can pivot to /watch/<platform>/<video>
    // and eyeball the description) plus raw_name and review_status.
    log.info('cleanup-phantom-collabs: phantom', {
      collaborator_id: id,
      stream_id: row.stream_id,
      raw_name: row.raw_name,
      review_status: row.review_status,
    });
  }

  let deleted = 0;
  if (!args.dryRun && phantomIds.length > 0) {
    for (let i = 0; i < phantomIds.length; i += DELETE_BATCH_SIZE) {
      if (args.signal.aborted) {
        log.warn('cleanup-phantom-collabs: aborted', {
          deletedSoFar: deleted,
          phantomsTotal: phantomIds.length,
        });
        break;
      }
      const batch = phantomIds.slice(i, i + DELETE_BATCH_SIZE);
      // Drizzle's `inArray` doesn't compose with raw `sql` helpers
      // identically across versions, so build the IN-clause manually
      // from the ids. Each id is a UUID we just SELECTed from the DB —
      // no need to re-validate. `RETURNING id` gives an authoritative
      // row count so the summary's `deleted` field reflects what the
      // DB actually removed (rather than what we ASKED to remove).
      const result = (await dbi.execute(sql`
        DELETE FROM stream_collaborator
        WHERE id IN ${sql`(${sql.join(batch.map((id) => sql`${id}::uuid`), sql`, `)})`}
        RETURNING id
      `)) as Array<{ id: string }>;
      deleted += result.length;
      log.info('cleanup-phantom-collabs: deleted batch', {
        batchSize: batch.length,
        totalDeleted: deleted,
        totalPhantoms: phantomIds.length,
      });
    }
  }

  const summary: CleanupSummary = {
    total_audited: rows.length,
    phantoms_found: phantomIds.length,
    deleted,
    dry_run: args.dryRun,
    by_review_status: byReviewStatus,
  };

  log.info('cleanup-phantom-collabs: done', { ...summary });
  // Emit a final JSON line on stdout for easy `| jq` of the summary in
  // an operator's terminal. The structured `log.info` above already
  // covers logging shippers; this is a convenience.
  console.log(JSON.stringify({ cleanup_phantom_collabs_summary: summary }));
  return summary;
}

// ===========================================================================
// Second pass: ended-stream reverse-mention phantoms (`--reverse-mentions`)
// ===========================================================================

/**
 * A candidate reverse-mention `stream_collaborator` row on an ENDED stream.
 * `targetChannelId` is the row's HOST channel (the stream owner); the row
 * chips `matchedChannelId` (the mentioner) onto that host. `anchorEpoch` is
 * the target stream's start anchor, used to bound the concurrency window.
 */
export interface ReverseMentionAuditRow {
  id: string;
  streamId: string;
  targetChannelId: string;
  matchedChannelId: string;
  /** Target stream's COALESCE(actual_start_at, scheduled_start_at, created_at) epoch seconds. */
  anchorEpoch: number;
}

/**
 * A concurrent source stream broadcast by a mentioner channel — the
 * candidate origin of a reverse-mention edge. Same fields the live linker
 * reads off `LiveStreamRow` to make its per-pair decision.
 */
export interface ReverseMentionSourceStream {
  channelId: string;
  title: string;
  description: string | null;
  anchorEpoch: number;
}

/**
 * Pure re-evaluation of the live linker's per-pair decision for ended-stream
 * reverse-mention rows. Returns the ids of rows that today's gate would NOT
 * recreate — i.e. phantoms safe to delete.
 *
 * `sourcesByChannel` maps a mentioner channelId → every stream that channel
 * broadcast (the candidate sources). For each audit row we look only at the
 * mentioner's streams that fall within `CO_BROADCAST_WINDOW_SECONDS` of the
 * target's anchor, then apply the EXACT live-linker gate:
 *
 *   1. roster-footer detection on the SOURCE description
 *      (`hasRosterFooterPattern`) → if it trips, match the source's TITLE
 *      only; otherwise match `title\ndescription` (lowercased), mirroring
 *      the `rosterFooterSources` / `useTitleOnly` branch in
 *      `linkReverseMentions`.
 *   2. the target HOST's chip tokens must `tokenMatches` that gated haystack.
 *
 * If ANY concurrent source still matches, the live linker would re-write the
 * row today → keep it. Only when NO source matches is the row a phantom.
 *
 * This is the ended-stream analogue of the live reconcile's `intendedPairs`
 * set: a pair survives iff today's gated scan would still produce it.
 */
export function findEndedReverseMentionPhantoms(
  rows: ReverseMentionAuditRow[],
  sourcesByChannel: ReadonlyMap<string, ReverseMentionSourceStream[]>,
  tokensByChannel: ReadonlyMap<string, HostTokens>,
): string[] {
  const phantomIds: string[] = [];
  for (const row of rows) {
    const hostTokens = tokensByChannel.get(row.targetChannelId);
    // If the host's tokens vanished (channel deactivated / unapproved) the
    // live linker wouldn't write the row today either — treat as phantom.
    if (!hostTokens || hostTokens.chipTokens.length === 0) {
      phantomIds.push(row.id);
      continue;
    }

    const sources = sourcesByChannel.get(row.matchedChannelId) ?? [];
    let stillMatches = false;
    for (const source of sources) {
      if (Math.abs(source.anchorEpoch - row.anchorEpoch) > CO_BROADCAST_WINDOW_SECONDS) {
        continue;
      }
      // Mirror the live linker's source-side footer gate exactly: a
      // roster-footer description is downgraded to title-only matching.
      const useTitleOnly =
        !!source.description &&
        hasRosterFooterPattern(
          source.description,
          source.channelId,
          tokensByChannel,
        );
      const haystack = useTitleOnly
        ? source.title.toLowerCase()
        : `${source.title}\n${source.description ?? ''}`.toLowerCase();
      if (hostTokens.chipTokens.some((tok) => tokenMatches(haystack, tok))) {
        stillMatches = true;
        break;
      }
    }

    if (!stillMatches) phantomIds.push(row.id);
  }
  return phantomIds;
}

interface ReverseMentionCleanupSummary {
  /** Ended-stream reverse-mention candidate rows examined. */
  total_audited: number;
  /** Candidates today's footer-gate would no longer create. */
  phantoms_found: number;
  /** Rows actually deleted (0 under --dry-run). */
  deleted: number;
  dry_run: boolean;
  /**
   * Source streams pulled for the footer re-scan. The SQL window prefilter
   * must keep this in the hundreds (~0.5 MB), not the whole roster history
   * (~31K rows / ~67 MB). Logged so a GH Actions run is enough to catch a
   * regression without a pg_stat_statements hunt.
   */
  source_rows: number;
  /** utf8 byte length of title+description over `source_rows`. */
  source_bytes: number;
}

/**
 * DB-backed entry point for the ended-stream reverse-mention cleanup.
 *
 * 1. SELECT candidate rows (the live-reconcile signature, but on ENDED
 *    streams) with the host channel id + target anchor epoch.
 * 2. Bulk-load mentioner-channel source streams that fall inside the
 *    ±CO_BROADCAST_WINDOW_SECONDS window of an audit row (not the
 *    mentioner's whole history) so the in-memory re-evaluation needs no
 *    per-row round trip.
 * 3. Load the roster chip-token map via the SAME `loadHostTokens` the live
 *    linker uses, so footer detection and token matching are identical.
 * 4. `findEndedReverseMentionPhantoms` decides; chunked DELETE (or skip on
 *    dry-run). Returns a summary for the final JSON log line.
 */
export async function runCleanupReverseMentionPhantoms(
  args: CleanupArgs,
): Promise<ReverseMentionCleanupSummary> {
  const dbi = db();

  // Candidate rows: reverse-mention writes (external_streamer_id IS NULL,
  // match_score IS NULL, confidence = 1, approved, raw_name = the matched
  // channel's display_name) sitting on ENDED streams. This is the exact
  // signature the live reconcile-DELETE uses, minus its live-set scoping —
  // we instead restrict to status = 'ended' (the rows the live path can
  // never reach). Ordered oldest-first for reproducible --limit runs.
  const limitClause = args.limit !== null ? sql`LIMIT ${args.limit}` : sql``;
  const candidateRows = (await dbi.execute(sql`
    SELECT
      sc.id AS id,
      sc.stream_id AS stream_id,
      s.channel_id AS target_channel_id,
      sc.matched_channel_id AS matched_channel_id,
      EXTRACT(EPOCH FROM COALESCE(s.actual_start_at, s.scheduled_start_at, s.created_at))::bigint
        AS anchor_epoch
    FROM stream_collaborator sc
    INNER JOIN stream s ON s.id = sc.stream_id
    INNER JOIN channel c ON c.id = sc.matched_channel_id
    WHERE s.status = 'ended'
      AND ${sql.raw(streamCollaboratorSourceSql('reverse_mention'))}
    ORDER BY sc.created_at ASC
    ${limitClause}
  `)) as Array<{
    id: string;
    stream_id: string;
    target_channel_id: string;
    matched_channel_id: string;
    anchor_epoch: string | number;
  }>;

  log.info('cleanup-reverse-mention-phantoms: starting', {
    candidates: candidateRows.length,
    dryRun: args.dryRun,
    limit: args.limit,
  });

  const auditRows: ReverseMentionAuditRow[] = candidateRows.map((r) => ({
    id: r.id,
    streamId: r.stream_id,
    targetChannelId: r.target_channel_id,
    matchedChannelId: r.matched_channel_id,
    anchorEpoch: Number(r.anchor_epoch),
  }));

  // Roster chip tokens — same loader the live linker uses, so footer
  // detection (`hasRosterFooterPattern`) and `tokenMatches` behave
  // identically here and in `linkReverseMentions`.
  const tokens = await loadHostTokens(dbi);
  const tokensByChannel = new Map<string, HostTokens>();
  for (const t of tokens) tokensByChannel.set(t.channelId, t);

  // Bulk-load the candidate sources: streams broadcast by the referenced
  // mentioner channels whose title/description we re-scan for the host's
  // tokens.
  //
  // The SQL pre-filters by the SAME ±CO_BROADCAST_WINDOW_SECONDS predicate
  // `findEndedReverseMentionPhantoms` applies in memory (a source outside
  // the window of every audit row on its channel is skipped unconditionally
  // there), so the filter is lossless — the in-memory pass still makes the
  // per-pair decision. Without it this query shipped EVERY stream of every
  // mentioner channel — the whole roster's history, ~31K rows / ~67 MB of
  // descriptions per nightly run — to evaluate a couple of hundred audit
  // rows, and was the single largest line item in Supabase egress
  // (2026-09-03 audit: 67 MB/run vs <1 MB with the window applied).
  const sourcesByChannel = new Map<string, ReverseMentionSourceStream[]>();
  let sourceRowCount = 0;
  let sourceBytes = 0;
  const matchedChannelIds = Array.from(
    new Set(auditRows.map((r) => r.matchedChannelId)),
  );
  if (matchedChannelIds.length > 0) {
    const channelIdList = sql.join(
      matchedChannelIds.map((id) => sql`${id}::uuid`),
      sql`, `,
    );
    // Distinct (mentioner channel, target anchor) pairs — the window is
    // evaluated per audit row, so a source qualifies if it sits within the
    // window of ANY audit row that names its channel.
    const anchorPairs = new Map<string, { channelId: string; anchorEpoch: number }>();
    for (const r of auditRows) {
      anchorPairs.set(`${r.matchedChannelId}|${r.anchorEpoch}`, {
        channelId: r.matchedChannelId,
        anchorEpoch: r.anchorEpoch,
      });
    }
    const anchorValues = sql.join(
      Array.from(anchorPairs.values()).map(
        (p) => sql`(${p.channelId}::uuid, ${p.anchorEpoch}::bigint)`,
      ),
      sql`, `,
    );
    const sourceRows = (await dbi.execute(sql`
      WITH audit_anchor(channel_id, anchor_epoch) AS (VALUES ${anchorValues})
      SELECT
        s.channel_id AS channel_id,
        s.title AS title,
        s.description AS description,
        EXTRACT(EPOCH FROM COALESCE(s.actual_start_at, s.scheduled_start_at, s.created_at))::bigint
          AS anchor_epoch
      FROM stream s
      WHERE s.channel_id IN (${channelIdList})
        AND EXISTS (
          SELECT 1 FROM audit_anchor a
          WHERE a.channel_id = s.channel_id
            AND abs(
              EXTRACT(EPOCH FROM COALESCE(s.actual_start_at, s.scheduled_start_at, s.created_at))::bigint
                - a.anchor_epoch
            ) <= ${CO_BROADCAST_WINDOW_SECONDS}::bigint
        )
    `)) as Array<{
      channel_id: string;
      title: string;
      description: string | null;
      anchor_epoch: string | number;
    }>;
    sourceRowCount = sourceRows.length;
    for (const r of sourceRows) {
      sourceBytes +=
        Buffer.byteLength(r.title ?? '', 'utf8') +
        Buffer.byteLength(r.description ?? '', 'utf8');
      let list = sourcesByChannel.get(r.channel_id);
      if (!list) {
        list = [];
        sourcesByChannel.set(r.channel_id, list);
      }
      list.push({
        channelId: r.channel_id,
        title: r.title,
        description: r.description,
        anchorEpoch: Number(r.anchor_epoch),
      });
    }
    log.info('cleanup-reverse-mention-phantoms: sources loaded', {
      source_rows: sourceRowCount,
      source_bytes: sourceBytes,
    });
  }

  const phantomIds = findEndedReverseMentionPhantoms(
    auditRows,
    sourcesByChannel,
    tokensByChannel,
  );

  const rowsById = new Map(auditRows.map((r) => [r.id, r] as const));
  for (const id of phantomIds) {
    const row = rowsById.get(id);
    if (!row) continue;
    // Per-row log so a dry-run is reviewable line-by-line — stream_id lets
    // the operator pivot to /watch and eyeball the (now-ended) stream.
    log.info('cleanup-reverse-mention-phantoms: phantom', {
      collaborator_id: id,
      stream_id: row.streamId,
      target_channel_id: row.targetChannelId,
      matched_channel_id: row.matchedChannelId,
    });
  }

  let deleted = 0;
  if (!args.dryRun && phantomIds.length > 0) {
    for (let i = 0; i < phantomIds.length; i += DELETE_BATCH_SIZE) {
      if (args.signal.aborted) {
        log.warn('cleanup-reverse-mention-phantoms: aborted', {
          deletedSoFar: deleted,
          phantomsTotal: phantomIds.length,
        });
        break;
      }
      const batch = phantomIds.slice(i, i + DELETE_BATCH_SIZE);
      const result = (await dbi.execute(sql`
        DELETE FROM stream_collaborator
        WHERE id IN ${sql`(${sql.join(batch.map((id) => sql`${id}::uuid`), sql`, `)})`}
        RETURNING id
      `)) as Array<{ id: string }>;
      deleted += result.length;
      log.info('cleanup-reverse-mention-phantoms: deleted batch', {
        batchSize: batch.length,
        totalDeleted: deleted,
        totalPhantoms: phantomIds.length,
      });
    }
  }

  const summary: ReverseMentionCleanupSummary = {
    total_audited: auditRows.length,
    phantoms_found: phantomIds.length,
    deleted,
    dry_run: args.dryRun,
    source_rows: sourceRowCount,
    source_bytes: sourceBytes,
  };

  log.info('cleanup-reverse-mention-phantoms: done', { ...summary });
  console.log(
    JSON.stringify({ cleanup_reverse_mention_phantoms_summary: summary }),
  );
  return summary;
}

// ===========================================================================
// Native (D1) passes
// ===========================================================================
//
// Same decisions, operator output and delete batching as the two PostgreSQL
// passes above; only the reads differ. D1 has no interactive transaction, so
// the store pages its reads and each delete batch is one atomic statement
// that re-checks the lane. Neither pass holds more than one page of stream
// text: the regex lane judges a stream as its text arrives, and the
// reverse-mention lane folds each page of sources into a "still matches" set.
// As in the PostgreSQL passes, the signal is consulted only between delete
// batches: a read in flight is left to finish, and a delete whose outcome is
// already decided is never reported as a cancellation.

/** Native regex-extractor audit. `store` is required; nothing here can reach
 * PostgreSQL. */
export async function runNativeCleanupPhantomCollabs(
  store: PhantomCleanupStore,
  args: CleanupArgs,
): Promise<CleanupSummary> {
  const candidates = await store.regexCandidates(args.limit);

  log.info('cleanup-phantom-collabs: starting', {
    candidates: candidates.length,
    dryRun: args.dryRun,
    limit: args.limit,
  });

  // A name that never occurs in the stream's text cannot be re-extracted:
  // `extractExternalStreamers` only returns substrings it captured. Those
  // rows are phantoms without loading the text. Every other row is judged by
  // the same `findPhantomRows` the PostgreSQL pass uses, once its stream's
  // text arrives.
  const phantoms = new Set<string>();
  const awaitingText = new Map<string, RegexLaneCandidate[]>();
  for (const candidate of candidates) {
    if (!candidate.namePresent) {
      phantoms.add(candidate.id);
      continue;
    }
    const list = awaitingText.get(candidate.streamId);
    if (list) list.push(candidate);
    else awaitingText.set(candidate.streamId, [candidate]);
  }
  await store.regexTexts(
    [...awaitingText.keys()],
    (texts) => {
      for (const text of texts) {
        const rows = awaitingText.get(text.streamId);
        if (!rows) throw new Error('cleanup-phantom-collabs: unexpected stream text');
        awaitingText.delete(text.streamId);
        const auditRows: AuditRow[] = rows.map((r) => ({
          id: r.id,
          stream_id: r.streamId,
          raw_name: r.rawName,
          review_status: r.reviewStatus,
          title: text.title,
          description: text.description,
          host: {
            slug: text.hostSlug,
            extraTokens: text.hostDisplayName ? [text.hostDisplayName] : null,
          },
        }));
        for (const id of findPhantomRows(auditRows)) phantoms.add(id);
      }
    },
  );
  // A stream that vanished between the two reads took its rows with it; the
  // counts below would no longer describe the database. Stop before deleting.
  if (awaitingText.size > 0) {
    throw new Error('cleanup-phantom-collabs: candidates changed during the audit; re-run');
  }

  const phantomRows = candidates.filter((c) => phantoms.has(c.id));
  const phantomIds = phantomRows.map((c) => c.id);
  const byReviewStatus: CleanupSummary['by_review_status'] = {
    pending: 0,
    approved: 0,
    rejected: 0,
  };
  for (const row of phantomRows) {
    byReviewStatus[row.reviewStatus] += 1;
    log.info('cleanup-phantom-collabs: phantom', {
      collaborator_id: row.id,
      stream_id: row.streamId,
      raw_name: row.rawName,
      review_status: row.reviewStatus,
    });
  }

  let deleted = 0;
  if (!args.dryRun && phantomIds.length > 0) {
    for (let i = 0; i < phantomIds.length; i += DELETE_BATCH_SIZE) {
      if (args.signal.aborted) {
        log.warn('cleanup-phantom-collabs: aborted', {
          deletedSoFar: deleted,
          phantomsTotal: phantomIds.length,
        });
        break;
      }
      const batch = phantomIds.slice(i, i + DELETE_BATCH_SIZE);
      deleted += await store.deletePhantoms('regex', batch);
      log.info('cleanup-phantom-collabs: deleted batch', {
        batchSize: batch.length,
        totalDeleted: deleted,
        totalPhantoms: phantomIds.length,
      });
    }
  }

  const summary: CleanupSummary = {
    total_audited: candidates.length,
    phantoms_found: phantomIds.length,
    deleted,
    dry_run: args.dryRun,
    by_review_status: byReviewStatus,
  };

  log.info('cleanup-phantom-collabs: done', { ...summary });
  console.log(JSON.stringify({ cleanup_phantom_collabs_summary: summary }));
  return summary;
}

/** Native ended-stream reverse-mention pass. `store` is required; nothing
 * here can reach PostgreSQL. */
export async function runNativeCleanupReverseMentionPhantoms(
  store: PhantomCleanupStore,
  args: CleanupArgs,
): Promise<ReverseMentionCleanupSummary> {
  const candidates = await store.reverseCandidates(args.limit);

  log.info('cleanup-reverse-mention-phantoms: starting', {
    candidates: candidates.length,
    dryRun: args.dryRun,
    limit: args.limit,
  });

  const auditRows: ReverseMentionAuditRow[] = candidates.map((c) => ({
    id: c.id,
    streamId: c.streamId,
    targetChannelId: c.targetChannelId,
    matchedChannelId: c.matchedChannelId,
    anchorEpoch: c.anchorEpoch,
  }));

  const tokens = await store.hostTokens();
  const tokensByChannel = new Map<string, HostTokens>();
  for (const t of tokens) tokensByChannel.set(t.channelId, t);

  // Only sources inside an audit row's ±CO_BROADCAST_WINDOW_SECONDS window are
  // read at all (the store applies the window in SQL). Each page is folded
  // into `stillMatches` with the same per-pair gate and then dropped: a row
  // `findEndedReverseMentionPhantoms` does NOT return for a page has a source
  // in that page that still names its host.
  const stillMatches = new Set<string>();
  let sourceRowCount = 0;
  let sourceBytes = 0;
  if (auditRows.length > 0) {
    await store.reverseSources(
      auditRows.map((r) => ({ channelId: r.matchedChannelId, anchorEpoch: r.anchorEpoch })),
      (sources) => {
        const sourcesByChannel = new Map<string, ReverseMentionSourceStream[]>();
        for (const s of sources) {
          sourceRowCount += 1;
          sourceBytes +=
            Buffer.byteLength(s.title ?? '', 'utf8') +
            Buffer.byteLength(s.description ?? '', 'utf8');
          let list = sourcesByChannel.get(s.channelId);
          if (!list) {
            list = [];
            sourcesByChannel.set(s.channelId, list);
          }
          list.push({
            channelId: s.channelId,
            title: s.title,
            description: s.description,
            anchorEpoch: s.anchorEpoch,
          });
        }
        const undecided = auditRows.filter((r) => !stillMatches.has(r.id));
        const unmatched = new Set(
          findEndedReverseMentionPhantoms(undecided, sourcesByChannel, tokensByChannel),
        );
        for (const r of undecided) if (!unmatched.has(r.id)) stillMatches.add(r.id);
      },
    );
    log.info('cleanup-reverse-mention-phantoms: sources loaded', {
      source_rows: sourceRowCount,
      source_bytes: sourceBytes,
    });
  }

  const phantomRows = auditRows.filter((r) => !stillMatches.has(r.id));
  const phantomIds = phantomRows.map((r) => r.id);
  for (const row of phantomRows) {
    log.info('cleanup-reverse-mention-phantoms: phantom', {
      collaborator_id: row.id,
      stream_id: row.streamId,
      target_channel_id: row.targetChannelId,
      matched_channel_id: row.matchedChannelId,
    });
  }

  let deleted = 0;
  if (!args.dryRun && phantomIds.length > 0) {
    for (let i = 0; i < phantomIds.length; i += DELETE_BATCH_SIZE) {
      if (args.signal.aborted) {
        log.warn('cleanup-reverse-mention-phantoms: aborted', {
          deletedSoFar: deleted,
          phantomsTotal: phantomIds.length,
        });
        break;
      }
      const batch = phantomIds.slice(i, i + DELETE_BATCH_SIZE);
      deleted += await store.deletePhantoms('reverse_mention', batch);
      log.info('cleanup-reverse-mention-phantoms: deleted batch', {
        batchSize: batch.length,
        totalDeleted: deleted,
        totalPhantoms: phantomIds.length,
      });
    }
  }

  const summary: ReverseMentionCleanupSummary = {
    total_audited: auditRows.length,
    phantoms_found: phantomIds.length,
    deleted,
    dry_run: args.dryRun,
    source_rows: sourceRowCount,
    source_bytes: sourceBytes,
  };

  log.info('cleanup-reverse-mention-phantoms: done', { ...summary });
  console.log(
    JSON.stringify({ cleanup_reverse_mention_phantoms_summary: summary }),
  );
  return summary;
}

/**
 * One cleanup run from explicit options rather than `process.argv`.
 * `reverseMentions` selects the ended-stream reverse-mention pass; otherwise
 * the regex-extractor audit runs. The daemon's daily job calls this with the
 * old scheduled workflow's options (`--reverse-mentions`, not dry-run, no
 * limit); the CLI below parses argv into the same shape.
 *
 * `store` selects the native passes. It is supplied only by the native worker
 * runtime; without it the PostgreSQL passes run exactly as before.
 */
export async function runCleanupPhantomCollabsWith({
  signal,
  store,
  reverseMentions,
  dryRun,
  limit,
}: {
  signal: AbortSignal;
  store?: PhantomCleanupStore;
  reverseMentions: boolean;
  dryRun: boolean;
  limit: number | null;
}): Promise<void> {
  const args = { signal, dryRun, limit };
  if (store) {
    assertPhantomCleanupStore(store);
    if (reverseMentions) await runNativeCleanupReverseMentionPhantoms(store, args);
    else await runNativeCleanupPhantomCollabs(store, args);
    return;
  }
  if (reverseMentions) {
    await runCleanupReverseMentionPhantoms(args);
    return;
  }
  await runCleanupPhantomCollabs(args);
}

/** CLI dispatch wrapper: parses `process.argv` into those options. */
export async function runCleanupPhantomCollabsCli({
  signal,
  store,
}: {
  signal: AbortSignal;
  store?: PhantomCleanupStore;
}): Promise<void> {
  await runCleanupPhantomCollabsWith({ signal, store, ...parseArgs(process.argv.slice(3)) });
}
