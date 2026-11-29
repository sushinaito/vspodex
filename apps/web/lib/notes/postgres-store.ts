import {getDb,streamNote,stream,channel,eq,and,desc,sql,type DB} from '@tsukimi/db';
import {NOTE_ALLOCATION_LOCK,NOTE_RESERVED_BYTES,NOTE_OPERATIONAL_RESERVE_BYTES,type NoteAdmissionReason} from './limits';
import type {NotesStore,NoteInput,NoteLimits,NoteAllocation,StreamNoteRow,MyNoteRow} from './store';

async function allocatePostgresNote(db: DB, input: NoteInput, limits: NoteLimits): Promise<NoteAllocation> {
  return db.transaction(async (tx) => {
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

async function listStreamNotesForUser(db: DB,
  userProfileId: string,
  streamId: string,
): Promise<StreamNoteRow[]> {
  const rows = await db
    .select({
      id: streamNote.id,
      body: streamNote.body,
      positionSeconds: streamNote.positionSeconds,
      createdAt: streamNote.createdAt,
    })
    .from(streamNote)
    .where(and(eq(streamNote.userId, userProfileId), eq(streamNote.streamId, streamId)))
    .orderBy(desc(streamNote.createdAt));
  return rows;
}

/**
 * Notes the signed-in user has authored across every stream. Sorted by most
 * recent first so the latest activity sits at the top. Grouping by stream is
 * done in the UI — the query stays flat so pagination (LIMIT/OFFSET) lands
 * cleanly if we add it later.
 */
async function listMyNotes(db: DB, userProfileId: string, limit = 200): Promise<MyNoteRow[]> {
  const rows = await db
    .select({
      id: streamNote.id,
      body: streamNote.body,
      positionSeconds: streamNote.positionSeconds,
      createdAt: streamNote.createdAt,
      streamId: stream.id,
      streamTitle: stream.title,
      streamThumbnailUrl: stream.thumbnailUrl,
      streamPlatform: stream.platform,
      streamPlatformVideoId: stream.platformVideoId,
      streamStatus: stream.status,
      channelId: channel.id,
      channelSlug: channel.slug,
      channelDisplayName: channel.displayName,
      channelAvatarUrl: channel.avatarUrl,
    })
    .from(streamNote)
    .innerJoin(stream, eq(stream.id, streamNote.streamId))
    .innerJoin(channel, eq(channel.id, stream.channelId))
    .where(eq(streamNote.userId, userProfileId))
    .orderBy(desc(streamNote.createdAt))
    .limit(limit);

  return rows.map((r) => ({
    id: r.id,
    body: r.body,
    positionSeconds: r.positionSeconds,
    createdAt: r.createdAt,
    stream: {
      id: r.streamId,
      title: r.streamTitle,
      thumbnailUrl: r.streamThumbnailUrl,
      platform: r.streamPlatform,
      platformVideoId: r.streamPlatformVideoId,
      status: r.streamStatus,
    },
    channel: {
      id: r.channelId,
      slug: r.channelSlug,
      displayName: r.channelDisplayName,
      avatarUrl: r.channelAvatarUrl,
    },
  }));
}

/** Original PostgreSQL storage, selected by default. */
export function createPostgresNotesStore(db:DB=getDb()):NotesStore {return {
 allocate:(input,limits)=>allocatePostgresNote(db,input,limits),
 listStream:(userId,streamId)=>listStreamNotesForUser(db,userId,streamId),
 listMy:(userId,limit)=>listMyNotes(db,userId,limit),
 async delete(userId,noteId){await db.delete(streamNote).where(and(eq(streamNote.id,noteId),eq(streamNote.userId,userId)));},
};}
