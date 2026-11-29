/**
 * Provenance predicates for stream_collaborator rows.
 *
 * Three writer lanes insert collaborator rows — the LLM pass, the regex
 * URL/handle extractor, and the reverse-mention sweep — and the cleanup /
 * reconcile passes must operate on exactly one lane at a time. Before the
 * `source` column existed, each reader re-derived which lane wrote a row from
 * combinations of the nullable columns (match_score IS NULL AND confidence = 1
 * AND raw_name = c.display_name …), a signature duplicated across
 * link-reverse-mentions.ts and cleanup-phantom-collabs.ts with long comments
 * explaining why every weaker discriminator lies. One of those readers
 * forgetting a clause silently audited the wrong lane in production.
 *
 * Writers now stamp `source`; this module is the one place that knows how to
 * read it back. The NULL fallback covers rows written between 0045 landing and
 * the deploy that stamped them — it reproduces each lane's legacy signature
 * verbatim, so behavior on those rows is identical to before.
 *
 * Those NULL rows are PERMANENT, not a draining backlog. All three writers
 * insert with ON CONFLICT (stream_id, raw_name) DO NOTHING, so a row written
 * during that window is never revisited and never stamped. `SELECT count(*)
 * … WHERE source IS NULL` is therefore NOT a readiness check: it reads 0 for
 * exactly one instant (after 0045's backfill commits, before the old worker's
 * next insert) and is non-zero forever after — which looks like "still
 * draining" when nothing is draining. Dropping the fallbacks requires a
 * follow-up migration that re-runs the backfill and takes the column NOT NULL,
 * applied AFTER the worker is confirmed running stamping code. Worker
 * auto-deploy is off, so that window stays open until someone fires the deploy
 * hook; treat its length as unbounded.
 */
import type { StreamCollaboratorSource } from './schema';

/**
 * Raw-SQL predicate (interpolate with `sql.raw(...)`; aliases are developer
 * constants) matching rows written by the given lane. Expects the query to
 * alias the table as `sc` and — for 'reverse_mention' — to have `channel c`
 * joined on `sc.matched_channel_id = c.id`.
 *
 * Each lane's row-STATE guards (the columns an admin action mutates after the
 * write) sit OUTSIDE the `source` disjunction so they hold for stamped and
 * legacy rows alike; only the write-time discriminators live in the NULL
 * fallback. Both readers feed DELETEs, so the candidate set stays exactly as
 * narrow as it was before `source` existed.
 */
export function streamCollaboratorSourceSql(source: StreamCollaboratorSource): string {
  switch (source) {
    case 'reverse_mention':
      // Legacy signature: the reverse-mention pass hardcodes confidence 1.0,
      // writes no match_score, approves immediately, and uses the mentioner's
      // display_name as raw_name so the (stream_id, raw_name) unique tuple is
      // stable across passes.
      //
      // review_status and raw_name gate BOTH arms, not just the fallback: they
      // are row STATE an admin mutates after the write, not lane provenance.
      // rejectCollaboratorAction sets review_status='rejected' and never
      // touches `source`, so folding them into the stamped arm would let a
      // rejected row back into the reconcile/cleanup DELETEs — deleting the
      // (stream_id, raw_name) tuple that is the only thing making a rejection
      // durable against the writer's `ON CONFLICT … DO NOTHING` re-insert.
      return `(
        sc.review_status = 'approved'
        AND sc.raw_name = c.display_name
        AND (sc.source = 'reverse_mention' OR (
          sc.source IS NULL
          AND sc.external_streamer_id IS NULL
          AND sc.matched_channel_id IS NOT NULL
          AND sc.match_score IS NULL
          AND sc.confidence = 1.0
        ))
      )`;
    case 'regex':
      // Legacy signature: the regex extractor only writes external rows,
      // never a match score, hardcodes confidence 1.0, and its raw_name always
      // has the URL/handle shape (a UC channel id or a bare handle) — the
      // discriminator that separates it from ancient LLM rows that also carry
      // NULL scores and occasional 1.0 confidences but Japanese display names.
      //
      // external_streamer_id and the raw_name shape gate BOTH arms for the
      // same reason as above: approveAsRosterAction re-points a row at a
      // roster channel (external_streamer_id := NULL) without clearing
      // `source`, and the phantom-cleanup DELETE must never reach an
      // admin-curated roster link. Keeping the shape gate unconditional also
      // stops one physical row landing in different lanes by write date —
      // the extractor's URL patterns capture {2,40} chars, wider than this
      // {3,30} class, and migration 0045 backfills those to 'llm'.
      return `(
        sc.external_streamer_id IS NOT NULL
        AND sc.raw_name ~ '^(UC[A-Za-z0-9_-]{20,24}|[A-Za-z0-9._-]{3,30})$'
        AND (sc.source = 'regex' OR (
          sc.source IS NULL
          AND sc.match_score IS NULL
          AND sc.confidence = 1.0
        ))
      )`;
    case 'llm':
      // No fallback, DELIBERATELY ASYMMETRIC — and a trap for the first
      // caller. The other two lanes match their window rows via the NULL arm;
      // this one cannot, because "unstamped" is not evidence of the LLM lane
      // (it is evidence of an old writer, any lane). So a row written in the
      // 0045→deploy window is invisible here, permanently — see the note above
      // on why those rows never drain.
      //
      // Harmless today: no production caller selects this lane (the readers
      // want regex or reverse-mention specifically, and the LLM lane is their
      // complement). Before adding one, either land the follow-up NOT NULL
      // migration or give this arm the same treatment as its siblings.
      return `sc.source = 'llm'`;
  }
}
