import { createD1ExternalLiveQueue } from '@tsukimi/db/d1';
import { readRows, uuid, type CommandBinding } from './d1-receipt';
import type { ExternalBackfillStore, ExternalBackfillStreamer } from './external-backfill-store';

const PAGE = 2000;
// The source's selection, oldest first over (review_status, created_at);
// ties, which PostgreSQL leaves unordered, are pinned by id.
const streamersSql = (continued: boolean) => `SELECT id,display_name,platform,platform_handle,platform_channel_id,created_at
  FROM public__external_streamer INDEXED BY public__external_streamer_review_idx
  WHERE review_status='approved' AND platform IN ('youtube','twitch')
    AND (platform_channel_id IS NOT NULL OR platform_handle IS NOT NULL OR secondary_channel_id IS NOT NULL OR secondary_handle IS NOT NULL)
    AND (?1 IS NULL OR id IN (SELECT value FROM json_each(?1)))
    ${continued ? 'AND created_at>=?2 AND (created_at>?2 OR id>?3)' : 'AND ?2 IS NULL AND ?3 IS NULL'}
  ORDER BY created_at,id LIMIT ?4`;

/** Construction performs no I/O. */
export function createD1ExternalBackfillStore(binding: CommandBinding): ExternalBackfillStore {
  if (!binding || typeof binding.prepare !== 'function' || typeof binding.batch !== 'function') throw new Error('Invalid external backfill store configuration');
  return {
    externalBackfillStorage: 'd1',
    liveQueue: createD1ExternalLiveQueue(binding),
    async streamers(ids) {
      const filter = ids.length ? JSON.stringify([...new Set(ids.map((value) => uuid(value.toLowerCase())))]) : null;
      const out: ExternalBackfillStreamer[] = [];
      let after: [string, string] | [null, null] = [null, null];
      for (;;) {
        const rows = await readRows(binding, streamersSql(after[0] !== null), [filter, after[0], after[1], PAGE], { maxRows: PAGE });
        for (const row of rows) {
          if ((row.platform !== 'youtube' && row.platform !== 'twitch') || typeof row.created_at !== 'string'
            || [row.display_name, row.platform_handle, row.platform_channel_id].some((v) => v !== null && typeof v !== 'string')) throw new Error('Invalid external backfill streamer');
          out.push({ id: uuid(row.id), display_name: row.display_name as string | null, platform: row.platform,
            platform_handle: row.platform_handle as string | null, platform_channel_id: row.platform_channel_id as string | null });
        }
        if (rows.length < PAGE) return out;
        const last = rows[rows.length - 1]!;
        after = [last.created_at as string, last.id as string];
      }
    },
  };
}
