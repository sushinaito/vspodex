import { setYouTubeStatusMode } from '@tsukimi/db/d1';
import { changedRow, readRows, uuid, writeBatch, type CommandBinding } from './d1-receipt';
import {
  decodeCollaborator, decodeCollaboratorChip, decodeExternalLiveControl, decodeGhostStream, decodeYouTubeStatusControl, stamp,
  type CollaboratorDeleteStore, type EndAndHideStore, type ExternalLiveControlStore, type OperatorRepairStores, type YouTubeStatusModeStore,
} from './operator-repair-store';

/**
 * Native D1 stores for the operator repairs. Reads are one bounded statement;
 * each change is one atomic batch whose every statement must acknowledge, and
 * "nothing changed" needs a receipt that wrote nothing (changedRow). Anything
 * else is an unknown outcome: nothing retries, and the operator inspects
 * before another command. The daemon never calls these.
 */
const NOW = "(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')";
const binding = (value: CommandBinding): CommandBinding => {
  if (!value || typeof value.prepare !== 'function' || typeof value.batch !== 'function') throw new Error('A native D1 binding is required');
  return value;
};

export function createD1YouTubeStatusModeStore(d1: CommandBinding): YouTubeStatusModeStore {
  const db = binding(d1);
  return {
    youtubeStatusModeStorage: 'd1',
    async inspect(signal) {
      const [row] = await readRows(db, `SELECT ${NOW} database_now,c.mode,c.generation,c.entered_at,c.dispatch_paused,c.dispatch_paused_at,
        c.strict_since,c.reconciled_generation,c.reconciled_at FROM (SELECT 1) one LEFT JOIN public__youtube_status_control c ON c.id=1`, [], { maxRows: 1, maxBytes: 4096, signal });
      if (!row) throw new Error('Invalid YouTube status control receipt; outcome unknown, do not retry');
      return { control: decodeYouTubeStatusControl(row), databaseNow: stamp(row.database_now, 'YouTube status control') };
    },
    // The ported 0097 barrier (app_youtube_mode_command): the same guards in
    // one batch, and a missing or malformed acknowledgement throws.
    apply: (transition, signal) => setYouTubeStatusMode(db, transition, signal),
  };
}

export function createD1ExternalLiveControlStore(d1: CommandBinding): ExternalLiveControlStore {
  const db = binding(d1);
  return {
    externalLiveControlStorage: 'd1',
    async inspect(signal) {
      const [row] = await readRows(db, 'SELECT enabled,twitch_day,twitch_requests FROM public__external_live_control WHERE id=1', [], { maxRows: 1, maxBytes: 4096, signal });
      return row ? decodeExternalLiveControl(row) : null;
    },
    async set(enabled, signal) {
      const [changed] = await writeBatch(db, [{
        sql: 'UPDATE public__external_live_control SET enabled=?1 WHERE id=1 AND enabled<>?1 RETURNING enabled,twitch_day,twitch_requests',
        params: [enabled ? 1 : 0], maxRows: 1,
      }], signal);
      const row = changedRow(changed!, 'external live control');
      if (row && decodeExternalLiveControl(row).enabled !== enabled) throw new Error('Invalid external live control receipt; outcome unknown, do not retry');
      return row ? decodeExternalLiveControl(row) : null;
    },
  };
}

const GHOST_COLUMNS = 'id stream_id,platform_video_id video_id,channel_id,title,status,is_hidden,hidden_reason,youtube_evidence,actual_start_at,actual_end_at,concurrent_viewers,updated_at';
// Every guard of the repair, evaluated on the row inside the batch. Canonical
// UTC text compares in time order. ?1 stream, ?2 video, ?3 end.
const ELIGIBLE = `id=?1 AND platform='youtube' AND platform_video_id=?2 AND status='live' AND is_hidden=0 AND youtube_evidence<2
  AND actual_start_at IS NOT NULL AND actual_start_at<=?3 AND ?3<=${NOW}`;

export function createD1EndAndHideStore(d1: CommandBinding): EndAndHideStore {
  const db = binding(d1);
  return {
    endAndHideStorage: 'd1',
    async inspect(videoId, signal) {
      const [row] = await readRows(db, `SELECT ${NOW} database_now,${GHOST_COLUMNS.split(',').map(c => 's.' + c).join(',')}
        FROM (SELECT 1) one LEFT JOIN public__stream s ON s.platform='youtube' AND s.platform_video_id=?1`, [videoId], { maxRows: 1, maxBytes: 16384, signal });
      if (!row) throw new Error('Invalid stream receipt; outcome unknown, do not retry');
      return { stream: decodeGhostStream(row), databaseNow: stamp(row.database_now, 'stream') };
    },
    async apply({ streamId, videoId, endAt }, signal) {
      const params = [uuid(streamId), videoId, endAt];
      // The history row is written from the same pre-change row the update
      // then guards on: both statements see one state, so both apply or neither.
      const [history, changed] = await writeBatch(db, [
        { sql: `INSERT INTO public__stream_status_history(stream_id,from_status,to_status,transitioned_at)
            SELECT id,'live','ended',${NOW} FROM public__stream WHERE ${ELIGIBLE} RETURNING stream_id`, params, maxRows: 1 },
        { sql: `UPDATE public__stream SET status='ended',actual_end_at=?3,youtube_evidence=2,concurrent_viewers=NULL,is_hidden=1,
            hidden_reason='upstream_gone',updated_at=${NOW} WHERE ${ELIGIBLE} RETURNING ${GHOST_COLUMNS}`, params, maxRows: 1 },
      ], signal);
      const recorded = changedRow(history!, 'stream repair'), row = changedRow(changed!, 'stream repair');
      if (!recorded !== !row || (recorded && recorded.stream_id !== streamId)) throw new Error('Invalid stream repair receipt; outcome unknown, do not retry');
      if (!row) return null;
      const stream = decodeGhostStream(row);
      if (!stream || stream.streamId !== streamId) throw new Error('Invalid stream repair receipt; outcome unknown, do not retry');
      return { stream, historyRows: 1 };
    },
  };
}

export function createD1CollaboratorDeleteStore(d1: CommandBinding): CollaboratorDeleteStore {
  const db = binding(d1);
  return {
    collaboratorDeleteStorage: 'd1',
    async inspect(collaboratorId, signal) {
      const [row] = await readRows(db, `SELECT sc.id collaborator_id,sc.stream_id,sc.raw_name,sc.review_status,sc.source,sc.matched_channel_id,
          sc.external_streamer_id,s.platform,s.platform_video_id video_id,s.title,c.display_name channel
        FROM public__stream_collaborator sc JOIN public__stream s ON s.id=sc.stream_id JOIN public__channel c ON c.id=s.channel_id WHERE sc.id=?1`,
      [uuid(collaboratorId)], { maxRows: 1, maxBytes: 65536, signal });
      return row ? decodeCollaboratorChip(row) : null;
    },
    async remove({ collaboratorId, streamId, rawName }, signal) {
      const [removed] = await writeBatch(db, [{
        sql: `DELETE FROM public__stream_collaborator WHERE id=?1 AND stream_id=?2 AND raw_name=?3
          RETURNING id collaborator_id,stream_id,raw_name,review_status,source,matched_channel_id,external_streamer_id`,
        params: [uuid(collaboratorId), uuid(streamId), rawName], maxRows: 1,
      }], signal);
      const row = changedRow(removed!, 'collaborator');
      if (!row) return null;
      const deleted = decodeCollaborator(row);
      if (deleted.collaboratorId !== collaboratorId) throw new Error('Invalid collaborator receipt; outcome unknown, do not retry');
      return deleted;
    },
  };
}

/** The four stores the native runtime carries. Construction performs no I/O. */
export function createD1OperatorRepairStores(d1: CommandBinding): OperatorRepairStores {
  return {
    youtubeStatusMode: createD1YouTubeStatusModeStore(d1),
    externalLiveControl: createD1ExternalLiveControlStore(d1),
    endAndHide: createD1EndAndHideStore(d1),
    collaboratorDelete: createD1CollaboratorDeleteStore(d1),
  };
}
