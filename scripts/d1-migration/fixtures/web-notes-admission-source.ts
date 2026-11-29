import { getDb, sql } from '@tsukimi/db';

export const NOTE_ALLOCATION_LOCK = 'note-storage-allocation-v1';
// 2,000 JS units admit at most 6,000 UTF-8 bytes. This allowance also covers
// tuple/index/page overhead; deletes never refund it before a physical sample.
export const NOTE_RESERVED_BYTES = 16_384;
export const NOTE_OPERATIONAL_RESERVE_BYTES = 2_000_000;
export type NoteAdmissionReason = 'busy' | 'missing' | 'scheduled' | 'account' | 'stream' | 'site' | 'capacity' | 'unavailable';

function setting(name: string, fallback: number, maximum: number): number {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new Error('Note storage configuration is unavailable. Please try again later.');
  }
  return value;
}

export function noteAdmissionLimits() {
  return {
    account: setting('NOTE_MAX_PER_ACCOUNT', 1_000, 5_000),
    site: setting('NOTE_MAX_SITE', 50_000, 100_000),
    databaseBytes: setting('NOTE_DATABASE_CEILING_BYTES', 460_000_000, 7_000_000_000),
    stream: 500,
  };
}

export async function allocateNote(input: {
  userId: string; streamId: string; body: string; positionSeconds: number | null;
}) {
  const limits = noteAdmissionLimits();
  return getDb().transaction(async (tx) => {
    // A subsequent READ COMMITTED statement must observe the prior writer's
    // commit. Do not fold this lock into the allocation CTE's older snapshot.
    const locked = await tx.execute(sql`SELECT
      set_config('statement_timeout', '3000', true),
      set_config('lock_timeout', '1000', true),
      pg_try_advisory_xact_lock(hashtextextended(${NOTE_ALLOCATION_LOCK}, 0)) AS acquired`);
    if (!locked[0]?.acquired) return { error: 'Notes are busy. Please try again shortly.', reason: 'busy' as NoteAdmissionReason };

    const rows = await tx.execute(sql`
      WITH usage AS MATERIALIZED (
        SELECT
          (SELECT status FROM stream WHERE id = ${input.streamId}::uuid) AS stream_status,
          (SELECT count(*) FROM (SELECT 1 FROM stream_note WHERE user_id = ${input.userId}::uuid LIMIT ${limits.account}) a) AS account_count,
          (SELECT count(*) FROM (SELECT 1 FROM stream_note LIMIT ${limits.site}) s) AS site_count,
          (SELECT count(*) FROM (SELECT 1 FROM stream_note WHERE user_id = ${input.userId}::uuid AND stream_id = ${input.streamId}::uuid LIMIT ${limits.stream}) v) AS stream_count
      ), sample AS MATERIALIZED (
        SELECT id,
          CASE WHEN measured_at IS NULL OR measured_at < statement_timestamp() - interval '60 seconds'
            OR measured_at > statement_timestamp()
            THEN (SELECT sum(pg_database_size(datname))::bigint FROM pg_database WHERE has_database_privilege(datname, 'CONNECT'))
            ELSE measured_database_bytes END AS database_bytes,
          CASE WHEN measured_at IS NULL OR measured_at < statement_timestamp() - interval '60 seconds'
            OR measured_at > statement_timestamp() THEN statement_timestamp() ELSE measured_at END AS sampled_at,
          CASE WHEN measured_at IS NULL OR measured_at < statement_timestamp() - interval '60 seconds'
            OR measured_at > statement_timestamp() THEN 0 ELSE reserved_bytes END AS reserved
        FROM note_storage_budget WHERE id = 1
      ), decision AS MATERIALIZED (
        SELECT CASE
          WHEN stream_status IS NULL THEN 'missing'
          WHEN stream_status = 'scheduled' THEN 'scheduled'
          WHEN account_count >= ${limits.account} THEN 'account'
          WHEN stream_count >= ${limits.stream} THEN 'stream'
          WHEN site_count >= ${limits.site} THEN 'site'
          WHEN database_bytes IS NULL OR database_bytes <= 0
            OR database_bytes + reserved + ${NOTE_RESERVED_BYTES} + ${NOTE_OPERATIONAL_RESERVE_BYTES} > ${limits.databaseBytes}::bigint THEN 'capacity'
          ELSE 'ok' END AS outcome
        FROM usage CROSS JOIN sample
      ), inserted AS (
        INSERT INTO stream_note (user_id, stream_id, body, position_seconds)
        SELECT ${input.userId}::uuid, ${input.streamId}::uuid, ${input.body}, ${input.positionSeconds}::integer
        FROM decision WHERE outcome = 'ok'
        RETURNING id, body, position_seconds, created_at
      ), budget AS (
        UPDATE note_storage_budget b SET measured_database_bytes = coalesce(sample.database_bytes, 0),
          measured_at = sample.sampled_at,
          reserved_bytes = sample.reserved + (SELECT count(*) FROM inserted) * ${NOTE_RESERVED_BYTES}
        FROM sample WHERE b.id = sample.id
          AND (b.measured_at IS DISTINCT FROM sample.sampled_at OR EXISTS (SELECT 1 FROM inserted))
        RETURNING b.id
      )
      SELECT decision.outcome, inserted.id, inserted.body, inserted.position_seconds, inserted.created_at
      FROM decision LEFT JOIN inserted ON true CROSS JOIN (SELECT count(*) FROM budget) persisted
    `);
    const row = rows[0];
    const errors: Record<string, string> = {
      missing: 'Stream not found.', scheduled: '直播尚未開始，無法新增筆記。',
      account: `已達帳號筆記上限（${limits.account}）。請刪除不需要的筆記後再試。`,
      stream: `已達此影片筆記上限（${limits.stream}）。`,
      site: '筆記儲存空間暫時已滿，請保留文字並稍後再試。',
      capacity: '筆記儲存空間暫時不足，請保留文字並稍後再試。',
    };
    // Returning a refusal commits the refreshed sample. Throwing in the
    // transaction would roll it back and repeat the catalog work on every try.
    if (!row || row.outcome !== 'ok' || !row.id) {
      return {
        error: errors[String(row?.outcome)] ?? 'Note storage is unavailable. Please try again later.',
        reason: (String(row?.outcome) in errors ? String(row?.outcome) : 'unavailable') as NoteAdmissionReason,
        limit: row?.outcome === 'account' ? limits.account : row?.outcome === 'stream' ? limits.stream : undefined,
      };
    }
    return { note: {
      id: String(row.id), body: String(row.body),
      positionSeconds: row.position_seconds == null ? null : Number(row.position_seconds),
      createdAt: new Date(String(row.created_at)).toISOString(),
    } };
  });
}
