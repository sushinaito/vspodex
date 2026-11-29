import { sql } from '@tsukimi/db';
import { isNativeClassifierStore, type ClassifierInputDb } from './input-store';
import {
  recentEndedDays,
  backlogClassifyDailyCap,
  tierCaseSql,
} from '../classify-candidate-priority';

/**
 * Which model this run's FIRST HTTP request will go to — i.e. the one the
 * `stream_classify_block` filter in `pickCandidates` must be keyed on.
 *
 * The two halves of the block guard have to agree on a model or they talk
 * past each other. Blocks are rows of `(stream_id, model)` on purpose: a
 * prompt one safety classifier refuses is routinely accepted by the next, so
 * a block says nothing about any other model. `classifyStreamWithLLM` skips
 * the primary's HTTP call entirely when its daily bucket is already marked
 * exhausted and goes straight to the fallback — and on such a run a
 * `(stream, primary)` row predicts nothing (the primary isn't being called)
 * while a `(stream, fallback)` row predicts a guaranteed-wasted request.
 *
 * Only ever the FIRST model matters: a refusal from the primary
 * short-circuits before the fallback hop, so at most one model per run can
 * burn a request on an already-known block.
 *
 * Pure + parameterised for tests.
 */
export function pickAttemptModel(
  primary: string,
  fallback: string | null | undefined,
  isExhausted: (model: string) => boolean,
): string {
  if (!fallback || fallback === primary) return primary;
  return isExhausted(primary) ? fallback : primary;
}

/**
 * Raw candidate row shape as returned by the `pickCandidates` raw-SQL
 * query. Drizzle's `db.execute(sql`...`)` (postgres-js) hydrates timestamp
 * columns as STRINGS, not `Date` objects — so the four timestamp fields are
 * typed `string | null` here and coerced to `Date` by `mapCandidateRow`.
 */
export interface RawCandidateRow {
  id: string;
  channelId: string;
  title: string;
  description: string | null;
  gameNameRaw: string | null;
  scheduledStartAt: string | null;
  actualStartAt: string | null;
  actualEndAt: string | null;
  status: 'scheduled' | 'live' | 'ended';
  createdAt: string;
  thumbnailUrl: string | null;
  hostName: string;
  hostSlug: string;
  tier: number;
}

/** Candidate row with timestamp columns hydrated back to `Date`. */
export interface CandidateRow extends Omit<
  RawCandidateRow,
  'scheduledStartAt' | 'actualStartAt' | 'actualEndAt' | 'createdAt'
> {
  scheduledStartAt: Date | null;
  actualStartAt: Date | null;
  actualEndAt: Date | null;
  createdAt: Date;
}

/**
 * Coerce the four timestamp columns of a raw candidate row back to `Date`.
 *
 * The raw-SQL `pickCandidates` query returns timestamps as strings (see
 * `RawCandidateRow`), but the downstream pipeline — `buildUserPrompt`'s
 * `.toISOString()` and the event-grouping helpers' Date comparisons —
 * expects real `Date` objects, exactly as the old Drizzle typed `.select()`
 * produced. `new Date(x)` is null-safe by guarding, and idempotent whether
 * `x` is an ISO string or already a `Date`.
 */
export function mapCandidateRow(r: RawCandidateRow): CandidateRow {
  return {
    ...r,
    scheduledStartAt: r.scheduledStartAt ? new Date(r.scheduledStartAt) : null,
    actualStartAt: r.actualStartAt ? new Date(r.actualStartAt) : null,
    actualEndAt: r.actualEndAt ? new Date(r.actualEndAt) : null,
    createdAt: new Date(r.createdAt),
  };
}

/**
 * Pick the next batch of unclassified streams under the
 * "prioritize current, drain backlog slowly" policy.
 *
 * Priority tiers (ascending = higher priority):
 *   0  live · 1  scheduled · 2  ended within RECENT_ENDED_DAYS
 *   ("recently ended") — all uncapped, always eligible.
 *   3  old-ended BACKLOG — eligible ONLY while today's backlog-classified
 *      count is below BACKLOG_CLASSIFY_DAILY_CAP; once the cap is hit,
 *      tier 3 is excluded for the rest of the UTC day so the new/live/
 *      scheduled/recent lanes keep their Gemini headroom.
 *
 * "Ended" recency uses `actual_end_at`, falling back to `created_at` for
 * the older ended rows that never recorded an explicit end time.
 *
 * Ordering: tier ASC, then by recency DESC within a tier (effective end
 * time for ended rows, created_at otherwise) so the newest of each tier —
 * and the newest backlog — drains first. `onConflictDoNothing` / the
 * attempt-cooldown pre-filter in the caller are unchanged.
 *
 * Also excludes streams under an unexpired safety-filter block for the model
 * this run will actually call first (`model` here is the caller's
 * `attemptModel`, not necessarily the configured primary — see the call
 * site), via `excludeBlocked` / migration 0033. This has to happen inside the
 * LIMIT, not in the caller's post-filter: a blocked stream never gets a
 * `stream_classification` row, so it sorts to the head of its tier on every
 * run and a caller-side filter would just hand back a shorter batch —
 * which is how a window of 20 blocked rows made the drain loop log
 * "queue empty, exiting" with real work still queued behind them.
 */
export async function pickCandidates(
  dbi: ClassifierInputDb,
  batch: number,
  model: string,
  excludeBlocked: boolean,
  excludedIds: readonly string[] = [],
) {
  const recentDays = recentEndedDays();
  const cap = backlogClassifyDailyCap();
  if (isNativeClassifierStore(dbi)) {
    return (await dbi.candidates({ batch, model, excludeBlocked, excludedIds, recentDays, backlogCap: cap })).map(mapCandidateRow);
  }

  const recentCutoff = sql`now() - (${recentDays} * interval '1 day')`;
  // One statement/snapshot rather than a count round-trip followed by a read.
  // Once `cap` rows are found, counting more cannot change eligibility. The
  // uncorrelated subquery is independent of candidate rows; current/live lanes
  // remain uncapped and neither the daemon cadence nor the batch size changes.
  const backlogFilter = sql`AND (
    s.status <> 'ended'
    OR coalesce(s.actual_end_at, s.created_at) >= ${recentCutoff}
    OR (
      SELECT count(*) < ${cap}
      FROM (
        SELECT 1
        FROM stream_classification classified
        JOIN stream old_stream ON old_stream.id = classified.stream_id
        WHERE classified.classified_at >= date_trunc('day', now() AT TIME ZONE 'UTC')
          AND old_stream.status = 'ended'
          AND old_stream.is_hidden = false
          AND coalesce(old_stream.actual_end_at, old_stream.created_at) < ${recentCutoff}
        LIMIT ${cap}
      ) AS used_backlog
    )
  )`;

  // Blocks are keyed (stream_id, model): a prompt one model's safety
  // classifier refuses is routinely accepted by the next, so swapping
  // STREAM_CLASSIFY_MODEL re-opens every block for free. `expires_at > now()`
  // makes the block a lease rather than a tombstone. Empty fragment when the
  // 0033 table isn't applied yet, which keeps the query valid on an
  // un-migrated DB.
  const blockFilter = excludeBlocked
    ? sql`AND NOT EXISTS (
        SELECT 1 FROM stream_classify_block b
        WHERE b.stream_id = s.id
          AND b.model = ${model}
          AND b.expires_at > now()
      )`
    : sql``;

  // Existing caches cap this union at 2,500 IDs. Bind each UUID separately:
  // postgres-js/Drizzle cannot safely bind a JS array through ANY here.
  const uniqueExcludedIds = [...new Set(excludedIds)];
  const cooldownFilter = uniqueExcludedIds.length
    ? sql`AND s.id NOT IN (${sql.join(
        uniqueExcludedIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})`
    : sql``;

  const rows = (await dbi.execute(sql`
    SELECT s.id,
           s.channel_id          AS "channelId",
           s.title,
           s.description,
           s.game_name_raw        AS "gameNameRaw",
           s.scheduled_start_at    AS "scheduledStartAt",
           s.actual_start_at       AS "actualStartAt",
           s.actual_end_at         AS "actualEndAt",
           s.status,
           s.created_at            AS "createdAt",
           s.thumbnail_url         AS "thumbnailUrl",
           c.display_name          AS "hostName",
           c.slug                  AS "hostSlug",
           ${tierCaseSql(recentCutoff)} AS tier
    FROM stream s
    LEFT JOIN stream_classification sc ON sc.stream_id = s.id
    JOIN channel c ON c.id = s.channel_id
    WHERE sc.stream_id IS NULL
      AND s.is_hidden = false
      ${backlogFilter}
      ${blockFilter}
      ${cooldownFilter}
    ORDER BY
      ${tierCaseSql(recentCutoff)} ASC,
      coalesce(s.actual_end_at, s.created_at) DESC
    LIMIT ${batch}
  `)) as RawCandidateRow[];

  // Coerce raw-SQL string timestamps back to Date — db.execute returns
  // timestamp columns as strings, but the rest of the pipeline expects the
  // Date objects the old Drizzle typed `.select()` produced.
  return rows.map(mapCandidateRow);
}
