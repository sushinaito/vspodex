import type { AnyD1Database } from 'drizzle-orm/d1';
import { withD1YouTubeCommit, youtubeAdmissionCalendar } from '@tsukimi/db/d1';
import type { ClassifierInputStore } from './input-store';
import type { RawCandidateRow } from './candidates';

type Binding = Pick<AnyD1Database, 'prepare'>;
const clock = "(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')";
const clockMs = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function text(value: string): string {
  if (typeof value !== 'string' || !value || new TextEncoder().encode(value).length > 4096
    || value.includes('\0') || /[\uD800-\uDFFF]/u.test(value)) throw new Error('Invalid classifier text');
  return value;
}
function day(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value))
    || new Date(value).toISOString().slice(0, 10) !== value) throw new Error('Invalid classifier day');
  return value;
}
function stamp(value: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.valueOf()) || date.getUTCFullYear() < 1 || date.getUTCFullYear() > 9999) throw new Error('Invalid classifier expiry');
  return date.toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');
}

/** No environment activation or PostgreSQL fallback. Each method has one
 * native operation; the shared callers retain budget/cooldown/guard policy.
 */
export function createD1ClassifierInputStore(binding: Binding): ClassifierInputStore {
  async function all<T>(sql: string, values: (string | number)[] = [], timeout = 10000): Promise<T[]> {
    const r = await withD1YouTubeCommit(timeout, async () => await binding.prepare(sql).bind(...values).all<T>() as { success: boolean; results: T[] });
    if (!r.success || !Array.isArray(r.results)) throw new Error('Unknown classifier query acknowledgement');
    return r.results;
  }
  async function run(sql: string, values: (string | number)[] = []): Promise<void> {
    const r = await withD1YouTubeCommit(10000, async () => await binding.prepare(sql).bind(...values).run() as { success: boolean; meta?: { changes?: number } });
    const changes = r.meta?.changes;
    if (!r.success || typeof changes !== 'number' || !Number.isInteger(changes) || changes < 0) throw new Error('Unknown classifier guard acknowledgement');
  }
  return {
    classifierStorage: 'd1',
    async reserveRequest(model, cap) {
      text(model);
      if (cap !== 500 && cap !== 1500) throw new Error('Invalid classifier request ceiling');
      const calendar = youtubeAdmissionCalendar(), started = performance.now();
      // SQL validates the application's IANA calendar against database time.
      // A wrong-day clock hint cannot reset a counter or authorize HTTP.
      const rows = await all<{ reserved: number; serverNowMs: number }>(`
        INSERT INTO public__llm_request_budget(model,usage_date,requests_reserved,updated_at)
        SELECT ?,?,1,${clock} WHERE ${clockMs}>=? AND ${clockMs}<?
        ON CONFLICT(model) DO UPDATE SET usage_date=excluded.usage_date,
          requests_reserved=CASE WHEN public__llm_request_budget.usage_date<excluded.usage_date THEN 1
            ELSE public__llm_request_budget.requests_reserved+1 END, updated_at=excluded.updated_at
        WHERE public__llm_request_budget.usage_date<excluded.usage_date
          OR (public__llm_request_budget.usage_date=excluded.usage_date AND public__llm_request_budget.requests_reserved<?)
        RETURNING requests_reserved AS reserved,${clockMs} AS serverNowMs`, [model, calendar.day, calendar.lo, calendar.hi, cap], 1000);
      if (rows.length > 1 || rows.some(r => !Number.isInteger(r.reserved) || r.reserved < 1 || r.reserved > cap
        || !Number.isSafeInteger(r.serverNowMs) || r.serverNowMs < calendar.lo || r.serverNowMs >= calendar.hi
        || r.serverNowMs + (performance.now() - started) >= calendar.hi)) {
        throw new Error('Unknown or expired classifier admission; retain debit and do not dispatch');
      }
      return rows.map(r => ({ reserved: r.reserved }));
    },
    async probeGuards() {
      const rows = await all<{ block: number; exhaustion: number }>(`SELECT
        EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='public__stream_classify_block') AS block,
        EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='public__llm_model_exhaustion') AS exhaustion`);
      const row = rows[0];
      if (rows.length !== 1 || !row || ![0, 1].includes(row.block) || ![0, 1].includes(row.exhaustion)) throw new Error('Unknown classifier guard probe');
      return { block: row.block === 1, exhaustion: row.exhaustion === 1 };
    },
    async writeBlock(streamId, model, reason, ttlDays) {
      if (!uuid.test(streamId) || !Number.isFinite(ttlDays) || ttlDays <= 0) throw new Error('Invalid classifier safety lease');
      // Source TTL accepts fractional days. Integer microseconds preserve its
      // expiry precision instead of rounding every lease to SQLite milliseconds.
      const micros = Math.round(ttlDays * 86_400_000_000);
      if (!Number.isSafeInteger(micros)) throw new Error('Classifier safety lease out of range');
      await run(`WITH expiry AS (SELECT ${clockMs}*1000+? AS us)
        INSERT INTO public__stream_classify_block(stream_id,model,reason,blocked_at,expires_at)
        SELECT ?,?,?,${clock},strftime('%Y-%m-%dT%H:%M:%S',us/1000000,'unixepoch')||'.'||printf('%06d',us%1000000)||'Z' FROM expiry WHERE true
        ON CONFLICT(stream_id,model) DO UPDATE SET reason=excluded.reason,blocked_at=excluded.blocked_at,expires_at=excluded.expires_at`,
      [micros, streamId, text(model), text(reason)]);
    },
    async writeExhaustion(record) {
      await run(`INSERT INTO public__llm_model_exhaustion(model,day,reset_at,marked_at)VALUES(?,?,?,${clock})
        ON CONFLICT(model,day) DO UPDATE SET reset_at=excluded.reset_at,marked_at=excluded.marked_at
        WHERE public__llm_model_exhaustion.reset_at<excluded.reset_at`, [text(record.model), day(record.day), stamp(record.resetAt)]);
    },
    readExhaustion: value => all(`SELECT model,reset_at AS resetAt FROM public__llm_model_exhaustion WHERE day=? AND reset_at>${clock}`, [day(value)]),
    deleteExpiredBlocks: () => run(`DELETE FROM public__stream_classify_block WHERE expires_at<=${clock}`),
    async candidates(input) {
      const { batch, model, excludeBlocked, recentDays, backlogCap } = input;
      const ids = [...new Set(input.excludedIds)];
      if (!Number.isInteger(batch) || batch < 0 || batch > 1000 || ids.length > 2500 || ids.some(v => !uuid.test(v))
        || !Number.isSafeInteger(recentDays) || recentDays < 0 || !Number.isSafeInteger(backlogCap) || backlogCap < 0
        || typeof excludeBlocked !== 'boolean') throw new Error('Invalid classifier candidate bounds');
      text(model);
      if (!batch) return [];
      const cutoff = `(SELECT recent_cutoff FROM limits)`;
      const tier = `CASE WHEN s.status='live' THEN 0 WHEN s.status='scheduled' THEN 1
        WHEN s.status='ended' AND coalesce(s.actual_end_at,s.created_at)>=${cutoff} THEN 2 ELSE 3 END`;
      const rows = await all<RawCandidateRow>(`WITH limits AS MATERIALIZED (
        SELECT strftime('%Y-%m-%dT%H:%M:%f',${clock},'-'||?||' days')||'000Z' AS recent_cutoff)
        SELECT s.id,s.channel_id AS channelId,s.title,s.description,s.game_name_raw AS gameNameRaw,
          s.scheduled_start_at AS scheduledStartAt,s.actual_start_at AS actualStartAt,s.actual_end_at AS actualEndAt,
          s.status,s.created_at AS createdAt,s.thumbnail_url AS thumbnailUrl,c.display_name AS hostName,c.slug AS hostSlug,${tier} AS tier
        FROM public__stream s LEFT JOIN public__stream_classification sc ON sc.stream_id=s.id
        JOIN public__channel c ON c.id=s.channel_id WHERE sc.stream_id IS NULL AND s.is_hidden=0
          AND (s.status<>'ended' OR coalesce(s.actual_end_at,s.created_at)>=${cutoff} OR (
            SELECT count(*)<? FROM (SELECT 1 FROM public__stream_classification classified
              JOIN public__stream old_stream ON old_stream.id=classified.stream_id
              WHERE classified.classified_at>=substr(${clock},1,10)||'T00:00:00.000000Z'
                AND old_stream.status='ended' AND old_stream.is_hidden=0
                AND coalesce(old_stream.actual_end_at,old_stream.created_at)<${cutoff} LIMIT ?)))
          ${excludeBlocked ? `AND NOT EXISTS(SELECT 1 FROM public__stream_classify_block b WHERE b.stream_id=s.id AND b.model=? AND b.expires_at>${clock})` : ''}
          ${ids.length ? 'AND s.id NOT IN(SELECT value FROM json_each(?))' : ''}
        ORDER BY ${tier} ASC,coalesce(s.actual_end_at,s.created_at) DESC LIMIT ?`,
      [recentDays, backlogCap, backlogCap, ...(excludeBlocked ? [model] : []), ...(ids.length ? [JSON.stringify(ids)] : []), batch]);
      if (rows.length > batch || rows.some(r => !uuid.test(r.id) || !uuid.test(r.channelId) || ![0, 1, 2, 3].includes(r.tier))) {
        throw new Error('Unknown classifier candidate acknowledgement');
      }
      return rows;
    },
  };
}
