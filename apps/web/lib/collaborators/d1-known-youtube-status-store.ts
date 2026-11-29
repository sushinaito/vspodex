import { currentQueryAbortSignal } from '@tsukimi/db';
import { claimWatchYouTubeStatus, claimWatchYouTubeVideoStatus, canonicalYouTubeStatusTimestamp, withD1YouTubeCommit, type WatchYouTubeWork } from '@tsukimi/db/d1';
import type { NativeWebBinding } from '@/lib/db/native-web-context';

interface Transition { claim: WatchYouTubeWork; status: string; start: string; end: string | null }
const utf8 = new TextEncoder();
const clock = "(strftime('%Y-%m-%dT%H:%M:%f','now')||'000Z')";
// Shift the integer second first so SQLite cannot round a .999999 fraction up.
const shift = (value: string, interval: string) => `(strftime('%Y-%m-%dT%H:%M:%S',substr(${value},1,19),'${interval}')||substr(${value},20))`;

/** Existing committed feature admission, followed by an exact lease/account update. */
export function createD1KnownYouTubeStatusStore(binding: NativeWebBinding) {
  const checked: NativeWebBinding = {
    prepare: sql => binding.prepare(sql),
    async batch<T>(statements: Parameters<NativeWebBinding['batch']>[0]) {
      const receipts = await binding.batch<T>(statements);
      if (!Array.isArray(receipts) || receipts.length !== statements.length
        || utf8.encode(JSON.stringify(receipts)).length > 256 * 1024
        || receipts.some(r => r?.success !== true || !Array.isArray(r.results)
          || !Number.isSafeInteger(r.meta?.rows_read) || r.meta.rows_read < 0
          || !Number.isSafeInteger(r.meta?.rows_written) || r.meta.rows_written < 0
          || !Number.isSafeInteger(r.meta?.size_after) || r.meta.size_after < 0)
        || receipts.reduce((n, r) => n + r.meta.rows_read, 0) > 100000
        || receipts.reduce((n, r) => n + r.meta.rows_written, 0) > 20000) {
        throw Error('Invalid watched-video receipt; do not retry');
      }
      return receipts;
    },
  };
  return {
    claim(kind: 'host' | 'video', identity: string, key: string, limit: number) {
      return (kind === 'host' ? claimWatchYouTubeStatus : claimWatchYouTubeVideoStatus)(checked, identity, key, limit, currentQueryAbortSignal());
    },
    async apply(transitions: Transition[], markPolled: boolean): Promise<{ id: string }[]> {
      if (!Array.isArray(transitions) || transitions.length > 24) throw Error('Invalid watched-video transition count');
      if (!transitions.length) return [];
      const rows = transitions.map(t => {
        if (!['live', 'ended'].includes(t.status) || !/^[0-9a-f-]{36}$/.test(t.claim.id)
          || !/^[A-Za-z0-9_-]{11}$/.test(t.claim.video_id) || !/^UC[A-Za-z0-9_-]{22}$/.test(t.claim.channel_id)
          || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(t.claim.checked_at)) throw Error('Invalid watched-video transition');
        return { ...t.claim, status: t.status, start: canonicalYouTubeStatusTimestamp(t.start), end: canonicalYouTubeStatusTimestamp(t.end) };
      });
      const wire = JSON.stringify(rows);
      if (utf8.encode(wire).length > 8192) throw Error('Watched-video transitions exceed8KiB');
      const receipts = await withD1YouTubeCommit(3000, () => checked.batch([checked.prepare(`
        WITH v AS(SELECT json_extract(value,'$.id') AS id,json_extract(value,'$.video_id') AS video,
          json_extract(value,'$.channel_id') AS owner,json_extract(value,'$.checked_at') AS lease,
          json_extract(value,'$.status') AS status,json_extract(value,'$.start') AS started,json_extract(value,'$.end') AS ended
          FROM json_each(?1))
        UPDATE public__external_stream AS es SET status=v.status,actual_start_at=v.started,actual_end_at=v.ended,
          updated_at=${clock},last_polled_at=CASE WHEN ?2 THEN ${clock} ELSE es.last_polled_at END,
          expires_at=CASE WHEN v.ended IS NOT NULL THEN ${shift('v.ended', '+24 hours')}
            ELSE max(es.expires_at,${shift('v.started', '+36 hours')}) END
        FROM v WHERE es.id=v.id AND es.platform='youtube' AND es.platform_video_id=v.video
          AND es.watch_status_checked_at=v.lease AND es.expires_at>${clock} AND es.status IN('scheduled','live')
          AND EXISTS(SELECT 1 FROM public__external_streamer x WHERE x.id=es.external_streamer_id AND x.review_status='approved'
            AND CASE WHEN x.platform='youtube' THEN x.platform_channel_id WHEN x.secondary_platform='youtube' THEN x.secondary_channel_id END=v.owner)
        RETURNING id
      `).bind(wire, +markPolled)]), currentQueryAbortSignal());
      const result = receipts[0]!, changed = result.results as { id: string }[];
      const expected = new Set(rows.map(r => r.id)), seen = new Set<string>();
      // meta.changes also counts trigger writes (the external-live observation
      // trigger when its control is enabled); the returned IDs are the proof.
      if (!Number.isSafeInteger(result.meta.changes) || result.meta.changes < changed.length || result.meta.rows_written < changed.length
        || changed.some(r => !r || !expected.has(r.id) || seen.has(r.id) || !seen.add(r.id))) {
        throw Error('Unknown watched-video commit acknowledgement; do not retry');
      }
      return changed;
    },
  };
}
