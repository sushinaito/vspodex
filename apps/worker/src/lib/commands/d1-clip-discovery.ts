import { clipChannel, createD1Db } from '@tsukimi/db/d1';
import type { AnyD1Database } from 'drizzle-orm/d1';
import type { ClipIngestStore } from '../clip/store';
import { readRows, utf8Bytes, writeBatch, type CommandBinding } from './d1-receipt';
import type { ClipDiscoveryStore } from './clip-discovery-store';

/** Same bound the PostgreSQL command uses for its description scan. */
const MINE_ROWS = 5000;
const MINED_MAX = 20000;
const KNOWN_CHUNK = 1000;
const PREFIX = 'youtube.com/channel/';
const PLATFORMS = clipChannel.platform.enumValues.map((value) => `'${value}'`).join(',');
if (!/^'[a-z]+'(,'[a-z]+')*$/.test(PLATFORMS)) throw new Error('Unexpected platform labels');

function channelId(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 256 || value.includes('\0')) throw new Error('Invalid candidate channel id');
  return value;
}

// The source runs /youtube\.com\/channel\/(UC[\w-]{22})/g over each of the
// 5,000 newest descriptions. A global regex resumes AFTER a match, and one
// position later after a failed attempt, so the scan below walks each
// description the same way instead of testing every occurrence independently.
// The result is ordered by where the source would first have met each id:
// newest description first, then position within it.
// SQLite does not allow the recursive reference inside a subquery, hence the
// repeated `at` expression.
const at = `instr(tail,'${PREFIX}')`;
const candidate = `substr(tail,${at}+${PREFIX.length},24)`;
// `UC[\w-]{22}` from the source regex. D1 caps a GLOB pattern at 50 bytes, so
// the 22-character class is tested as "24 long, starts UC, nothing else".
const valid = `(length(${candidate})=24 AND substr(${candidate},1,2)='UC' AND ${candidate} NOT GLOB '*[^A-Za-z0-9_-]*')`;
const mineSql = `WITH RECURSIVE scan(published_at,row_id,step,tail,hit) AS(
    SELECT published_at,id,0,description,NULL FROM(
      SELECT id,published_at,description FROM public__clip_video INDEXED BY app_worker_clip_video_published
      WHERE description IS NOT NULL ORDER BY published_at DESC,id DESC LIMIT ?1)
    WHERE instr(description,'${PREFIX}UC')>0
    UNION ALL
    SELECT published_at,row_id,step+1,
      CASE WHEN ${valid} THEN substr(tail,${at}+${PREFIX.length + 24}) ELSE substr(tail,${at}+1) END,
      CASE WHEN ${valid} THEN ${candidate} END
    FROM scan WHERE ${at}>0),
  met AS(SELECT hit,published_at,row_id,step,row_number() OVER(PARTITION BY hit ORDER BY published_at DESC,row_id DESC,step) AS pick FROM scan WHERE hit IS NOT NULL)
  SELECT hit AS id FROM met WHERE pick=1 ORDER BY published_at DESC,row_id DESC,step LIMIT ?2`;
const knownSql = `SELECT w.value AS id FROM json_each(?1) w WHERE
  EXISTS(SELECT 1 FROM public__channel_platform_link l WHERE l.platform='youtube' AND l.platform_channel_id=w.value)
  OR EXISTS(SELECT 1 FROM public__clip_channel k WHERE k.platform IN(${PLATFORMS}) AND k.platform_channel_id=w.value)`;

/** Construction performs no I/O. `clips` is the runtime's shared clip store. */
export function createD1ClipDiscoveryStore(
  binding: CommandBinding,
  clips: Pick<ClipIngestStore, 'quotaSnapshot' | 'createBudget'>,
): ClipDiscoveryStore {
  if (!binding || typeof binding.prepare !== 'function' || typeof binding.batch !== 'function'
    || typeof clips?.quotaSnapshot !== 'function' || typeof clips.createBudget !== 'function') throw new Error('Invalid clip discovery store configuration');
  const db = createD1Db(binding as AnyD1Database);
  return {
    clipDiscoveryStorage: 'd1',
    quotaSnapshot: () => clips.quotaSnapshot(),
    createBudget: (maxUnits) => clips.createBudget(maxUnits),
    async minedChannelIds(signal) {
      const rows = await readRows(binding, mineSql, [MINE_ROWS, MINED_MAX + 1], { maxRows: MINED_MAX + 1, signal });
      if (rows.length > MINED_MAX) throw new Error('Mined clip channel bound exceeded');
      const found = new Set<string>();
      for (const row of rows) {
        if (typeof row.id !== 'string' || !/^UC[A-Za-z0-9_-]{22}$/.test(row.id) || found.has(row.id)) throw new Error('Invalid mined clip channel id');
        found.add(row.id);
      }
      return found;
    },
    async knownChannelIds(ids, signal) {
      const wanted = [...new Set(ids.map(channelId))], known = new Set<string>();
      for (let start = 0; start < wanted.length; start += KNOWN_CHUNK) {
        const chunk = wanted.slice(start, start + KNOWN_CHUNK), allowed = new Set(chunk);
        for (const row of await readRows(binding, knownSql, [JSON.stringify(chunk)], { maxRows: chunk.length, signal })) {
          if (typeof row.id !== 'string' || !allowed.has(row.id)) throw new Error('Invalid known clip channel row');
          known.add(row.id);
        }
      }
      return known;
    },
    async queueChannel(candidate, signal) {
      channelId(candidate.platformChannelId);
      if (!(candidate.licenseVerifiedAt instanceof Date) || !Number.isFinite(candidate.licenseVerifiedAt.valueOf())
        || (candidate.discoveredVia !== 'search' && candidate.discoveredVia !== 'description-link')) throw new Error('Invalid clip channel candidate');
      const statement = db.insert(clipChannel).values({
        platform: 'youtube',
        platformChannelId: candidate.platformChannelId,
        displayName: candidate.displayName,
        licenseNumber: candidate.licenseNumber,
        licenseAgency: candidate.licenseAgency,
        licenseVerifiedAt: candidate.licenseVerifiedAt,
        uploadsPlaylistId: candidate.uploadsPlaylistId,
        discoveredVia: candidate.discoveredVia,
        reviewStatus: 'pending',
      }).onConflictDoNothing().returning({ platformChannelId: clipChannel.platformChannelId }).toSQL();
      if (utf8Bytes(JSON.stringify(statement.params)) > 65536) throw new Error('Clip channel candidate exceeds its byte bound');
      // `meta.changes` also counts the search-index triggers, so the inserted
      // row itself is the acknowledgement: none when an existing row won.
      const [result] = await writeBatch(binding, [{ sql: statement.sql, params: statement.params as Array<string | number | null>, maxRows: 1 }], signal);
      if (result!.results.some((row) => row.platform_channel_id !== candidate.platformChannelId)) throw new Error('Unknown clip channel acknowledgement; do not retry');
    },
  };
}
