/**
 * One-time backfill: fold `stream_classification.game_canonical` onto the
 * spellings `normalizeGameCanonical` agrees with.
 *
 * The column is free-form LLM output and had drifted into duplicate spellings
 * — "VALORANT" vs "Valorant" split 3,767 rows down the middle, and ~125 other
 * variants covering ~2,100 rows. Every surface that groups or filters on the
 * column (category index, search facets, game chips, event detection) saw two
 * entries where there is one game.
 *
 * This script does NOT carry a mapping of its own. It applies
 * `normalizeGameCanonical` from @tsukimi/db — the same function the classify
 * write path now runs on every new row — so after this runs the table is a
 * fixed point of that function and the two cannot disagree. Adding an alias
 * there means re-running this; that is the intended workflow, and re-running
 * is safe because the fold is idempotent.
 *
 * Only `game_canonical` is written. `resolved_topic_slug` is derived from it,
 * but no fold changes which slug a name resolves to (asserted below and
 * covered by a unit test), so there is no second repair pass to forget.
 *
 * Dry-run by default — prints the plan and writes nothing. Pass --apply to
 * commit.
 *
 * Run from apps/worker (the --env-file path is relative to the cwd):
 *   ./node_modules/.bin/tsx --env-file=.env scripts/backfill-game-canonical.ts
 *   ./node_modules/.bin/tsx --env-file=.env scripts/backfill-game-canonical.ts --apply
 */
import { normalizeGameCanonical, resolveTopicSlug, sql } from '@tsukimi/db';
import { db, closeDb } from '../src/lib/db';

interface Variant {
  from: string;
  to: string;
  rows: number;
}

async function main() {
  const apply = process.argv.includes('--apply');
  const dbi = db();

  // One aggregate read — never select the rows themselves. Supabase egress is
  // the binding quota here and the row bodies are not needed: the UPDATE
  // matches on the value, not on ids.
  const scanned = (await dbi.execute(sql`
    SELECT game_canonical AS name, count(*)::int AS rows
    FROM stream_classification
    WHERE game_canonical IS NOT NULL
    GROUP BY 1
    ORDER BY 2 DESC, 1 ASC
  `)) as unknown as Array<{ name: string; rows: number }>;

  const totalRows = scanned.reduce((a, r) => a + r.rows, 0);
  const variants: Variant[] = [];
  for (const r of scanned) {
    const to = normalizeGameCanonical(r.name);
    if (to && to !== r.name) variants.push({ from: r.name, to, rows: r.rows });
  }

  // Guard rails. Any of these failing means the mapping and the data have
  // drifted apart, and a blind UPDATE would make things worse than it found
  // them.
  const problems: string[] = [];
  for (const v of variants) {
    // The target must itself be stable, or the fold has a cycle and re-running
    // this script would keep rewriting the same rows.
    const settled = normalizeGameCanonical(v.to);
    if (settled !== v.to) {
      problems.push(`"${v.from}" -> "${v.to}" -> "${settled}" (not a fixed point)`);
    }
    // A fold that moves a row to a different topic slug would silently
    // invalidate the stored resolved_topic_slug this script does not touch.
    if (resolveTopicSlug(v.from) !== resolveTopicSlug(v.to)) {
      problems.push(
        `"${v.from}" [${resolveTopicSlug(v.from)}] -> "${v.to}" [${resolveTopicSlug(v.to)}] (slug drift)`,
      );
    }
  }
  if (problems.length) {
    console.error(`refusing to run — ${problems.length} mapping problem(s):`);
    for (const p of problems) console.error(`  ${p}`);
    await closeDb();
    process.exit(1);
  }

  // Report grouped by destination, so the reviewer reads one line per game
  // rather than one per variant.
  const byTarget = new Map<string, Variant[]>();
  for (const v of variants) {
    const list = byTarget.get(v.to);
    if (list) list.push(v);
    else byTarget.set(v.to, [v]);
  }
  const groups = [...byTarget.entries()]
    .map(([to, v]) => ({ to, v, rows: v.reduce((a, x) => a + x.rows, 0) }))
    .sort((a, b) => b.rows - a.rows);

  for (const g of groups) {
    console.log(
      `${String(g.rows).padStart(5)}  ${g.to}\n         <- ${g.v
        .map((x) => `"${x.from}" (${x.rows})`)
        .join(', ')}`,
    );
  }

  const movedRows = variants.reduce((a, v) => a + v.rows, 0);
  const distinctAfter = new Set(scanned.map((r) => normalizeGameCanonical(r.name))).size;
  console.log(
    `\n${variants.length} variants -> ${groups.length} names; ` +
      `${movedRows} of ${totalRows} rows; ` +
      `distinct ${scanned.length} -> ${distinctAfter}`,
  );

  if (!variants.length) {
    console.log('nothing to do — the column already matches the normalizer.');
    await closeDb();
    process.exit(0);
  }

  if (!apply) {
    console.log('\nDRY RUN — nothing written. Re-run with --apply to commit.');
    await closeDb();
    process.exit(0);
  }

  // Single statement, so the rewrite is atomic and every reader sees either
  // the old spellings or the new ones. Matching on the value (not on ids
  // captured during the scan) also means rows the classifier writes while this
  // runs are folded by the same statement instead of being missed.
  //
  // Built as a VALUES list of nested fragments: postgres.js binds a JS array
  // as a single parameter, so `IN ${array}` and sql.array() do not do what
  // they look like they do here.
  const pairs = variants.map((v) => sql`(${v.from}::text, ${v.to}::text)`);
  const res = await dbi.execute(sql`
    UPDATE stream_classification AS sc
    SET game_canonical = m.canonical
    FROM (VALUES ${sql.join(pairs, sql`, `)}) AS m(variant, canonical)
    WHERE sc.game_canonical = m.variant
  `);
  const updated = (res as unknown as { count?: number }).count ?? movedRows;
  console.log(`\napplied: ${updated} rows updated`);

  // Re-read and confirm the table is now a fixed point. Cheap (one aggregate)
  // and it is the only thing that proves the write did what the plan said.
  const after = (await dbi.execute(sql`
    SELECT DISTINCT game_canonical AS name
    FROM stream_classification
    WHERE game_canonical IS NOT NULL
  `)) as unknown as Array<{ name: string }>;
  const residual = after.filter((r) => normalizeGameCanonical(r.name) !== r.name);
  if (residual.length) {
    console.error(`WARNING: ${residual.length} value(s) still fold:`);
    for (const r of residual) console.error(`  "${r.name}" -> "${normalizeGameCanonical(r.name)}"`);
  } else {
    console.log(`verified: ${after.length} distinct values, none fold further`);
  }

  await closeDb();
  process.exit(residual.length ? 1 : 0);
}

main().catch(async (e) => {
  console.error(e);
  await closeDb().catch(() => {});
  process.exit(1);
});
