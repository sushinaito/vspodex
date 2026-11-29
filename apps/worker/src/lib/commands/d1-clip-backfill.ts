import type { ClipLanguage, ClipLanguageSource } from '@tsukimi/db';
import type { ClipJobsStore } from '../clip/jobs-store';
import { readRows, utf8Bytes, uuid, type CommandBinding } from './d1-receipt';
import type { ClipBackfillStore } from './clip-backfill-store';

/** Largest `--max-videos` the native walk accepts (the adapter's own default cap). */
export const MAX_BACKFILL_VIDEOS = 10000;
const EXISTING_CHUNK = 50;
const ENTRY_BYTES = 262144;
const LANGUAGES = new Set(['zh-Hant', 'zh-Hans', 'en', 'ja', 'ko', 'other']);
const SOURCES = new Set(['metadata', 'model', 'heuristic', 'manual']);

// Approved channels oldest first, over (review_status, created_at). Ties,
// which PostgreSQL leaves unordered, are pinned by id.
const channelsSql = `SELECT id,platform_channel_id,uploads_playlist_id,language,language_source,display_name
  FROM public__clip_channel INDEXED BY public__clip_channel_review_idx
  WHERE review_status='approved' AND (?1 IS NULL OR platform_channel_id=?1) ORDER BY created_at,id LIMIT ?2`;

function bounded(count: number, max: number): void {
  if (!Number.isSafeInteger(count) || count < 0 || count > max) throw new Error('Clip backfill bound exceeded');
}

/** Construction performs no I/O. `jobs` is the runtime's shared clip store. */
export function createD1ClipBackfillStore(binding: CommandBinding, jobs: ClipJobsStore): ClipBackfillStore {
  if (!binding || typeof binding.prepare !== 'function' || typeof jobs?.existing !== 'function' || typeof jobs.assertInput !== 'function') {
    throw new Error('Invalid clip backfill store configuration');
  }
  const ingest = {
    ...jobs,
    assertInput(entries, requestedLimit = entries.length) {
      bounded(requestedLimit, MAX_BACKFILL_VIDEOS); bounded(entries.length, MAX_BACKFILL_VIDEOS);
      for (let start = 0; start < entries.length; start += EXISTING_CHUNK) jobs.assertInput(entries.slice(start, start + EXISTING_CHUNK));
      for (const entry of entries) if (utf8Bytes(JSON.stringify(entry)) > ENTRY_BYTES) throw new Error('Clip entry exceeds its byte bound');
    },
    async existing(clipChannelId, videoIds, signal) {
      bounded(videoIds.length, MAX_BACKFILL_VIDEOS);
      const out = [];
      for (let start = 0; start < videoIds.length; start += EXISTING_CHUNK) {
        out.push(...await jobs.existing(clipChannelId, videoIds.slice(start, start + EXISTING_CHUNK), signal));
      }
      return out;
    },
  } satisfies ClipJobsStore;
  return {
    clipBackfillStorage: 'd1',
    jobs,
    ingest,
    async channels(onlyPlatformChannelId, limit) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 5000
        || (onlyPlatformChannelId !== null && (typeof onlyPlatformChannelId !== 'string' || !onlyPlatformChannelId || onlyPlatformChannelId.length > 256))) {
        throw new Error('Invalid clip backfill selection');
      }
      const rows = await readRows(binding, channelsSql, [onlyPlatformChannelId, limit], { maxRows: limit, maxBytes: 1048576 });
      return rows.map((row) => {
        if (typeof row.platform_channel_id !== 'string' || (row.uploads_playlist_id !== null && typeof row.uploads_playlist_id !== 'string')
          || (row.language !== null && !LANGUAGES.has(row.language as string)) || (row.language_source !== null && !SOURCES.has(row.language_source as string))
          || (row.display_name !== null && typeof row.display_name !== 'string')) throw new Error('Invalid clip backfill channel');
        return { id: uuid(row.id), platformChannelId: row.platform_channel_id, uploadsPlaylistId: row.uploads_playlist_id as string | null,
          language: row.language as ClipLanguage | null, languageSource: row.language_source as ClipLanguageSource | null,
          displayName: row.display_name as string | null };
      });
    },
  };
}
