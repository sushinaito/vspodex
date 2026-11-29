import { sql } from '@tsukimi/db';
import { db } from '../db';
import {
  decodeCollaborator, decodeCollaboratorChip, decodeExternalLiveControl, decodeGhostStream, decodeYouTubeStatusControl,
  integer, stamp,
  type CollaboratorDeleteStore, type EndAndHideStore, type ExternalLiveControlStore, type YouTubeStatusModeStore,
} from './operator-repair-store';

/**
 * PostgreSQL stores for the operator repairs: the documented SQL, one
 * statement or one transaction per change, decoded exactly as the native
 * stores decode. Construction performs no I/O.
 */
type Row = Record<string, unknown>;
const run = async (query: ReturnType<typeof sql>): Promise<Row[]> => (await db().execute(query)) as unknown as Row[];
// Canonical UTC microsecond text, the form D1 stores.
const utc = (column: string) => sql.raw(`to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`);

export function createPostgresYouTubeStatusModeStore(): YouTubeStatusModeStore {
  return {
    youtubeStatusModeStorage: 'postgres',
    async inspect(signal) {
      signal?.throwIfAborted();
      const [row] = await run(sql`SELECT c.mode,c.generation::text AS generation,${utc('c.entered_at')} AS entered_at,c.dispatch_paused,
          ${utc('c.dispatch_paused_at')} AS dispatch_paused_at,c.strict_since::text AS strict_since,
          c.reconciled_generation::text AS reconciled_generation,${utc('c.reconciled_at')} AS reconciled_at,${utc('now()')} AS database_now
        FROM (SELECT 1) one LEFT JOIN youtube_status_control c ON c.id`);
      if (!row) throw new Error('Invalid YouTube status control receipt; outcome unknown, do not retry');
      return { control: decodeYouTubeStatusControl(row), databaseNow: stamp(row.database_now, 'YouTube status control') };
    },
    async apply({ generation, mode, paused, drained }, signal) {
      signal?.throwIfAborted();
      // 0097's barrier: generation compare-and-swap, legacy refusal, drain,
      // reconciliation and fresh-day activation guards, all in SQL.
      const [row] = await run(sql`SELECT set_youtube_status_mode(${generation}::bigint,${mode},${paused},${drained})::text AS generation`);
      return integer(row?.generation, 'YouTube status mode');
    },
  };
}

export function createPostgresExternalLiveControlStore(): ExternalLiveControlStore {
  return {
    externalLiveControlStorage: 'postgres',
    async inspect(signal) {
      signal?.throwIfAborted();
      const [row] = await run(sql`SELECT enabled,twitch_day::text AS twitch_day,twitch_requests FROM external_live_control WHERE id`);
      return row ? decodeExternalLiveControl(row) : null;
    },
    async set(enabled, signal) {
      signal?.throwIfAborted();
      // docs/runbook-external-live.md: `UPDATE external_live_control SET enabled=… WHERE id`.
      const [row] = await run(sql`UPDATE external_live_control SET enabled=${enabled} WHERE id AND enabled IS DISTINCT FROM ${enabled}
        RETURNING enabled,twitch_day::text AS twitch_day,twitch_requests`);
      return row ? decodeExternalLiveControl(row) : null;
    },
  };
}

const ghostColumns = (alias: string) => sql.raw(`${alias}.id AS stream_id,${alias}.platform_video_id AS video_id,${alias}.channel_id,${alias}.title,
  ${alias}.status::text AS status,${alias}.is_hidden,${alias}.hidden_reason,${alias}.youtube_evidence::int AS youtube_evidence,
  to_char(${alias}.actual_start_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS actual_start_at,
  to_char(${alias}.actual_end_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS actual_end_at,
  ${alias}.concurrent_viewers,to_char(${alias}.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at`);

export function createPostgresEndAndHideStore(): EndAndHideStore {
  return {
    endAndHideStorage: 'postgres',
    async inspect(videoId, signal) {
      signal?.throwIfAborted();
      const [row] = await run(sql`SELECT ${ghostColumns('s')},${utc('now()')} AS database_now
        FROM (SELECT 1) one LEFT JOIN stream s ON s.platform='youtube' AND s.platform_video_id=${videoId}`);
      if (!row) throw new Error('Invalid stream receipt; outcome unknown, do not retry');
      return { stream: decodeGhostStream(row), databaseNow: stamp(row.database_now, 'stream') };
    },
    async apply({ streamId, videoId, endAt }, signal) {
      signal?.throwIfAborted();
      // The manual repair (strict_status_unlisted_live_never_ends): one
      // transaction under the youtube-stream advisory lock every status
      // writer takes, every guard re-checked on the locked row.
      const rows = await db().transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL lock_timeout='1s'`);
        await tx.execute(sql`SET LOCAL statement_timeout='5s'`);
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('youtube-stream:'||${videoId},97002))`);
        return (await tx.execute(sql`WITH changed AS (
            UPDATE stream SET status='ended',actual_end_at=${endAt}::timestamptz,youtube_evidence=2,concurrent_viewers=NULL,
              is_hidden=true,hidden_reason='upstream_gone',updated_at=now()
            WHERE id=${streamId}::uuid AND platform='youtube' AND platform_video_id=${videoId} AND status='live' AND NOT is_hidden
              AND youtube_evidence<2 AND actual_start_at IS NOT NULL AND actual_start_at<=${endAt}::timestamptz AND ${endAt}::timestamptz<=now()
            RETURNING *),
          history AS (INSERT INTO stream_status_history(stream_id,from_status,to_status,transitioned_at)
            SELECT id,'live','ended',now() FROM changed RETURNING stream_id)
          SELECT ${ghostColumns('changed')},(SELECT count(*) FROM history)::int AS history_rows FROM changed`)) as unknown as Row[];
      });
      if (rows.length > 1) throw new Error('Invalid stream repair receipt; outcome unknown, do not retry');
      const [row] = rows;
      if (!row) return null;
      const stream = decodeGhostStream(row);
      if (!stream || stream.streamId !== streamId) throw new Error('Invalid stream repair receipt; outcome unknown, do not retry');
      return { stream, historyRows: integer(row.history_rows, 'stream repair') };
    },
  };
}

export function createPostgresCollaboratorDeleteStore(): CollaboratorDeleteStore {
  return {
    collaboratorDeleteStorage: 'postgres',
    async inspect(collaboratorId, signal) {
      signal?.throwIfAborted();
      // The same resolution as the approver's delete.mjs: the row, its stream and channel.
      const [row] = await run(sql`SELECT sc.id AS collaborator_id,sc.stream_id,sc.raw_name,sc.review_status::text AS review_status,sc.source,
          sc.matched_channel_id,sc.external_streamer_id,s.platform::text AS platform,s.platform_video_id AS video_id,s.title,c.display_name AS channel
        FROM stream_collaborator sc JOIN stream s ON s.id=sc.stream_id JOIN channel c ON c.id=s.channel_id WHERE sc.id=${collaboratorId}::uuid`);
      return row ? decodeCollaboratorChip(row) : null;
    },
    async remove({ collaboratorId, streamId, rawName }, signal) {
      signal?.throwIfAborted();
      const rows = await run(sql`DELETE FROM stream_collaborator WHERE id=${collaboratorId}::uuid AND stream_id=${streamId}::uuid AND raw_name=${rawName}
        RETURNING id AS collaborator_id,stream_id,raw_name,review_status::text AS review_status,source,matched_channel_id,external_streamer_id`);
      if (rows.length > 1) throw new Error('Invalid collaborator receipt; outcome unknown, do not retry');
      return rows[0] ? decodeCollaborator(rows[0]) : null;
    },
  };
}
