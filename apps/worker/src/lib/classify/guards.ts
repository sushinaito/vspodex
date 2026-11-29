import { sql } from '@tsukimi/db';
import { isNativeClassifierStore, type ClassifierInputDb, type GuardTables } from './input-store';
import { log } from '../log';
import { blockTtlDays } from '../classify-block-cache';
import { googleQuotaDayKey } from '../google-quota-day';
import {
  modelExhaustionRegistry,
  type ExhaustionRecord,
} from '../model-exhaustion';

// ---------------------------------------------------------------------------
// Persistent classifier guards (migration 0033_classify_guard_persistence).
//
// `classifyBlockCache` and `modelExhaustionRegistry` are module-level Maps,
// which was only ever sound for a long-lived daemon. The classifier that
// actually runs in production is .github/workflows/classify-streams.yml — a
// cron that fires every 30 minutes and boots a BRAND-NEW Node process each
// time (Render's in-process tick is a no-op; its Singapore egress gets
// 400 FAILED_PRECONDITION from Google). Every guard therefore reset 48×/day:
// one stream that trips Gemini's PROHIBITED_CONTENT filter sat at the head of
// the LIFO candidate window and burned 48 requests/day — ~10% of the primary
// model's 500 RPD ceiling — and with DEFAULT_BATCH=20 a window full of such
// rows made the run log "queue empty, exiting" with real work left unclassified.
//
// DEGRADES GRACEFULLY when the tables are absent. This repo's migration
// tracking is broken (see docs/runbook-migrations.md), so migrations
// are applied to prod BY HAND and this code will run for some window against a
// DB that doesn't have the relations yet. We probe once per process with
// `to_regclass` — which returns NULL rather than throwing — and fall back to
// the pure in-memory behaviour, logging once. Consequence worth knowing: the
// probe result is cached for the process lifetime, so applying the migration
// while the Render daemon is up doesn't take effect there until it restarts
// (every GH Actions run re-probes, which is the path that matters).
// ---------------------------------------------------------------------------

const guardTablesByDb = new WeakMap<ClassifierInputDb, GuardTables>();

export async function ensureGuardTables(
  dbi: ClassifierInputDb,
): Promise<{ block: boolean; exhaustion: boolean }> {
  const cached = guardTablesByDb.get(dbi);
  if (cached) return cached;
  let guardTables: GuardTables;
  try {
    const rows = (isNativeClassifierStore(dbi) ? [await dbi.probeGuards()] : await dbi.execute(sql`
      SELECT to_regclass('public.stream_classify_block') IS NOT NULL AS "block",
             to_regclass('public.llm_model_exhaustion')  IS NOT NULL AS "exhaustion"
    `)) as Array<{ block: boolean; exhaustion: boolean }>;
    guardTables = {
      block: rows[0]?.block === true,
      exhaustion: rows[0]?.exhaustion === true,
    };
    if (!guardTables.block || !guardTables.exhaustion) {
      log.warn('classify: guard tables missing, in-memory guards only', {
        ...guardTables,
      });
    }
  } catch (err) {
    // A failed probe must not take the classifier down — the in-memory
    // guards are exactly the pre-0033 behaviour, which worked.
    log.warn('classify: guard-table probe failed, in-memory guards only', {
      error: String(err),
    });
    guardTables = { block: false, exhaustion: false };
  }
  guardTablesByDb.set(dbi, guardTables);
  return guardTables;
}

// In-flight guard writes. They're fired without awaiting (the exhaustion
// persister is a synchronous callback invoked from deep inside the LLM HTTP
// path), but the GH Actions run is killed by `timeout --signal=INT` at its
// wall-clock budget — so an unflushed INSERT would be lost on exactly the runs
// that most need it recorded, i.e. the long ones that hit the daily cap.
// `flushGuardWrites` drains them before the tick returns.
const pendingGuardWrites = new Set<Promise<unknown>>();

export function trackGuardWrite(p: Promise<unknown>): void {
  // `.catch` first: both helpers already log and swallow internally, so a
  // rejection here would be a bug — but an untracked one would surface as an
  // unhandled rejection and, under Node 22's default, kill the run.
  const tracked = p.catch(() => undefined);
  pendingGuardWrites.add(tracked);
  void tracked.finally(() => pendingGuardWrites.delete(tracked));
}

export async function flushGuardWrites(): Promise<void> {
  if (pendingGuardWrites.size === 0) return;
  await Promise.allSettled([...pendingGuardWrites]);
}

/**
 * Record a safety-filter block durably so `pickCandidates` can exclude the
 * stream on FUTURE processes, not just this one.
 *
 * The lease end is computed server-side (`now() + N * interval '1 day'`)
 * rather than passed in as a JS `Date`: postgres-js throws
 * ERR_INVALID_ARG_TYPE at runtime when a `Date` is interpolated into a raw
 * `db.execute(sql`...`)`, and the only safe alternatives are an
 * `.toISOString()` string with an explicit `::timestamptz` cast or — as here —
 * never sending a timestamp at all.
 */
export async function persistClassifyBlock(
  dbi: ClassifierInputDb,
  streamId: string,
  model: string,
  reason: string,
): Promise<void> {
  const tables = await ensureGuardTables(dbi);
  if (!tables.block) return;
  const ttlDays = blockTtlDays();
  try {
    if (isNativeClassifierStore(dbi)) await dbi.writeBlock(streamId, model, reason, ttlDays);
    else await dbi.execute(sql`
      INSERT INTO stream_classify_block (stream_id, model, reason, blocked_at, expires_at)
      VALUES (
        ${streamId}::uuid,
        ${model},
        ${reason},
        now(),
        now() + (${ttlDays} * interval '1 day')
      )
      ON CONFLICT (stream_id, model) DO UPDATE
        SET reason     = EXCLUDED.reason,
            blocked_at = EXCLUDED.blocked_at,
            expires_at = EXCLUDED.expires_at
    `);
  } catch (err) {
    // Non-fatal: the in-memory cache still suppresses this stream for the
    // rest of the run, we just lose the cross-process suppression.
    log.warn('classify: block persist failed', {
      streamId,
      model,
      error: String(err),
    });
  }
}

async function persistModelExhaustion(
  dbi: ClassifierInputDb,
  record: ExhaustionRecord,
): Promise<void> {
  const tables = await ensureGuardTables(dbi);
  if (!tables.exhaustion) return;
  try {
    // `day` / `resetAt` are strings with explicit casts — see the Date hazard
    // noted on persistClassifyBlock. A new confirmed violation can repair a
    // legacy UTC mark with an earlier reset; never shorten an existing reset.
    if (isNativeClassifierStore(dbi)) await dbi.writeExhaustion(record);
    else await dbi.execute(sql`
      INSERT INTO llm_model_exhaustion (model, day, reset_at, marked_at)
      VALUES (${record.model}, ${record.day}::date, ${record.resetAt}::timestamptz, now())
      ON CONFLICT (model, day) DO UPDATE
        SET reset_at = EXCLUDED.reset_at, marked_at = EXCLUDED.marked_at
        WHERE llm_model_exhaustion.reset_at < EXCLUDED.reset_at
    `);
  } catch (err) {
    log.warn('classify: model-exhaustion persist failed', {
      model: record.model,
      day: record.day,
      error: String(err),
    });
  }
}

let exhaustionPersisterDb: ClassifierInputDb | null = null;

/**
 * Wire the registry's durable sink to this process's db handle. Idempotent —
 * the daemon calls the tick on a loop and `db()` returns the same pooled
 * handle every time.
 */
export function installExhaustionPersister(dbi: ClassifierInputDb): void {
  if (exhaustionPersisterDb === dbi) return;
  exhaustionPersisterDb = dbi;
  modelExhaustionRegistry.setPersister((record) => {
    trackGuardWrite(persistModelExhaustion(dbi, record));
  });
}

/** Pacific day whose persisted guard state has already been loaded this process. */
const hydratedDays = new WeakMap<ClassifierInputDb, string>();

/**
 * Seed the in-memory exhaustion registry from the persistent store, once per
 * process and again after a Pacific-midnight rollover (the daemon outlives the
 * reset; the cron process doesn't). Also drops lapsed block leases — pure
 * housekeeping, since `pickCandidates` already filters on `expires_at`.
 */
export async function hydrateGuards(
  dbi: ClassifierInputDb,
  tables: { block: boolean; exhaustion: boolean },
): Promise<void> {
  const day = googleQuotaDayKey();
  if (hydratedDays.get(dbi) === day) return;
  // Stamp before the queries: a failure here must not retry on every tick.
  hydratedDays.set(dbi, day);

  if (tables.exhaustion) {
    try {
      const rows = (isNativeClassifierStore(dbi) ? await dbi.readExhaustion(day) : await dbi.execute(sql`
        SELECT model, reset_at AS "resetAt"
        FROM llm_model_exhaustion
        WHERE day = ${day}::date AND reset_at > now()
      `)) as Array<{ model: string; resetAt: unknown }>;
      // `db.execute` hydrates timestamptz as a STRING, not a Date — but it is
      // Postgres' own format (`2026-07-26 00:00:00+00`), NOT the ISO-8601 that
      // `nextGoogleQuotaResetIso` produces and that `ExhaustionEntry.resetAt` is
      // otherwise always in. Normalise unconditionally rather than passing the
      // string straight through: `resetAtFor` picks the earliest reset by raw
      // string comparison, and ' ' (0x20) sorts before 'T' (0x54), so a
      // hydrated entry would always win that comparison regardless of the
      // actual time and the wrong value would land in the "all models
      // daily-exhausted" log line. An unparseable value degrades to '', which
      // `hydrate` skips rather than inventing an expiry — the same guard also
      // covers the (never-observed) case of the driver handing back a real
      // Date, since assuming otherwise is what broke pickCandidates in prod.
      const records = rows.map((r) => {
        const ms = new Date(r.resetAt as string | Date).getTime();
        return {
          model: r.model,
          resetAt: Number.isFinite(ms) ? new Date(ms).toISOString() : '',
        };
      });
      const loaded = modelExhaustionRegistry.hydrate(records);
      if (loaded > 0) {
        log.info('classify: restored daily model exhaustion', {
          day,
          models: records.map((r) => r.model),
        });
      }
    } catch (err) {
      log.warn('classify: model-exhaustion hydrate failed', { error: String(err) });
    }
  }

  if (tables.block) {
    try {
      if (isNativeClassifierStore(dbi)) await dbi.deleteExpiredBlocks();
      else await dbi.execute(sql`DELETE FROM stream_classify_block WHERE expires_at <= now()`);
    } catch (err) {
      log.warn('classify: expired block sweep failed', { error: String(err) });
    }
  }
}
