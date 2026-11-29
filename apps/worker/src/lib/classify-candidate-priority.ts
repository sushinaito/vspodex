/**
 * Pure helpers for the classify candidate-selection policy:
 * "Prioritize current, drain backlog slowly."
 *
 * `pickCandidates` (now in lib/classify/candidates.ts) used to order purely by
 * `created_at DESC` with no status/scope awareness, so it burned the
 * entire 500/day Gemini budget on ~18,800 ancient `ended` archives and
 * starved the ~30 new/live streams created each day. These helpers
 * implement priority tiers + a per-UTC-day cap on backlog (old-ended)
 * classifications so current streams are always classified promptly while
 * the backlog drains at a bounded rate.
 *
 * Tiers (lower number = higher priority):
 *   0  status='live'              — always eligible
 *   1  status='scheduled'         — always eligible
 *   2  status='ended' AND ended (actual_end_at, or created_at fallback)
 *      within RECENT_ENDED_DAYS   — always eligible ("recently ended")
 *   3  everything else            — old-ended BACKLOG, capped per UTC day
 *
 * The cap is enforced in SQL via a separate count query; these helpers
 * own the env parsing + the column choice + the tier predicate strings so
 * the policy is unit-testable without a DB.
 */

import { sql, type SQL } from 'drizzle-orm';

export const DEFAULT_RECENT_ENDED_DAYS = 3;
export const DEFAULT_BACKLOG_CLASSIFY_DAILY_CAP = 150;

/**
 * The tier expression AS SQL — the single expression `pickCandidates` uses
 * for both its projection and its ORDER BY. Used to be spelled out twice in
 * the query plus mirrored by candidateTier; all three now live in this
 * module, the one place that owns the policy. Expects the stream row
 * aliased as `s`. `recentCutoff` is an SQL timestamp expression — callers
 * compute it in SQL (e.g. `now() - ($days * interval '1 day')`) so the
 * comparison happens on the database's clock, not the worker's.
 */
export function tierCaseSql(recentCutoff: SQL): SQL {
  return sql`CASE
    WHEN s.status = 'live' THEN 0
    WHEN s.status = 'scheduled' THEN 1
    WHEN s.status = 'ended'
      AND coalesce(s.actual_end_at, s.created_at) >= ${recentCutoff} THEN 2
    ELSE 3
  END`;
}

/**
 * Days an `ended` stream counts as "recently ended" (tier 2, uncapped)
 * rather than "backlog" (tier 3, capped). Env: `RECENT_ENDED_DAYS`.
 */
export function recentEndedDays(env: NodeJS.ProcessEnv = process.env): number {
  return parsePositiveInt(env.RECENT_ENDED_DAYS, DEFAULT_RECENT_ENDED_DAYS);
}

/**
 * Max number of BACKLOG (old-ended, tier 3) streams that may be classified
 * per UTC day. Once today's backlog-classified count reaches this, tier 3
 * is excluded from candidate selection for the rest of the UTC day.
 * Env: `BACKLOG_CLASSIFY_DAILY_CAP`.
 */
export function backlogClassifyDailyCap(env: NodeJS.ProcessEnv = process.env): number {
  return parsePositiveInt(env.BACKLOG_CLASSIFY_DAILY_CAP, DEFAULT_BACKLOG_CLASSIFY_DAILY_CAP);
}

/**
 * Whether tier-3 (backlog) candidates are still eligible given today's
 * backlog-classified count. Pure so the gate is unit-testable.
 */
export function backlogEligible(backlogClassifiedToday: number, cap: number): boolean {
  return backlogClassifiedToday < cap;
}

/**
 * Compute the priority tier for a single stream row. Mirrors the SQL
 * `CASE` expression in `pickCandidates` so the policy can be tested
 * against in-memory rows. `endedAt` is the effective end time —
 * `actual_end_at` when present, else `created_at` as a fallback (some
 * older ended rows never recorded an end time).
 */
export interface CandidateRow {
  status: 'live' | 'scheduled' | 'ended';
  /** actual_end_at; null when the stream never recorded an explicit end. */
  actualEndAt: Date | null;
  /** created_at; the fallback "recency" signal when actualEndAt is null. */
  createdAt: Date;
}

export function candidateTier(
  row: CandidateRow,
  now: number,
  recentDays: number,
): 0 | 1 | 2 | 3 {
  if (row.status === 'live') return 0;
  if (row.status === 'scheduled') return 1;
  // status === 'ended'
  const endedAt = row.actualEndAt ?? row.createdAt;
  const ageMs = now - endedAt.getTime();
  const recentMs = recentDays * 24 * 60 * 60 * 1000;
  return ageMs <= recentMs ? 2 : 3;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}
