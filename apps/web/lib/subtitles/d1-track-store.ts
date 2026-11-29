import { currentQueryAbortSignal } from '@tsukimi/db';
import { withD1YouTubeCommit } from '@tsukimi/db/d1';
import type { NativeWebBinding } from '@/lib/db/native-web-context';
import { createNativePublicRead, nativeVisibleStreamWhere } from '@/lib/db/d1-public-read';

type Track = {
  revision: string; sourceLang: string; targetLang: string; model: string;
  cues: unknown[] | null; payloadKey: string | null; payloadSha256: string | null;
  payloadBytes: number | null; cueCount: number | null;
};
const utf8 = new TextEncoder();
/** Current track only. Object admission/integrity and response caching stay in GET. */
export function createD1SubtitleTrackStore(binding: NativeWebBinding) {
  const read = createNativePublicRead(binding);
  return {
    visible: (platform: string, videoId: string) => read<{ id: string }>(`SELECT s.id FROM public__stream s JOIN public__channel c ON c.id=s.channel_id
      WHERE s.platform=? AND s.platform_video_id=? AND s.is_members_only=0 AND ${nativeVisibleStreamWhere('s', 'c')} LIMIT 1`, [platform, videoId], 1),
    async track(platform: string, videoId: string): Promise<Track[]> {
      const receipts = await withD1YouTubeCommit(5000, () => binding.batch([binding.prepare(`SELECT revision,source_lang AS sourceLang,target_lang AS targetLang,model,cues,
        payload_key AS payloadKey,payload_sha256 AS payloadSha256,payload_bytes AS payloadBytes,cue_count AS cueCount
        FROM public__subtitle_track WHERE platform=? AND platform_video_id=? AND target_lang='zh-Hant' LIMIT 1`).bind(platform, videoId)]), currentQueryAbortSignal());
      // D1 stores the JSON document as text. A single source-valid row can
      // expand again when wrapped in the D1 receipt (escaped control bytes).
      // This post-read guard does not replace the pre-activation data/memory fit.
      if (!Array.isArray(receipts) || receipts.length !== 1 || utf8.encode(JSON.stringify(receipts)).length > 16 * 1024 * 1024)
        throw Error('Invalid subtitle track receipt');
      const r = receipts[0]!;
      if (r.success !== true || !Array.isArray(r.results) || r.results.length > 1
        || !Number.isSafeInteger(r.meta?.rows_read) || r.meta.rows_read < 0 || r.meta.rows_written !== 0
        || !Number.isSafeInteger(r.meta?.size_after) || r.meta.size_after < 0) throw Error('Invalid subtitle track receipt');
      return (r.results as (Omit<Track, 'cues'> & { cues: string | null })[]).map(row => ({ ...row, cues: row.cues == null ? null : JSON.parse(row.cues) }));
    },
    async job(platform: string, videoId: string) {
      const rows = await read<{ stage: string; pct: number | null; updatedAt: string }>(`SELECT stage,pct,updated_at AS updatedAt FROM public__subtitle_job_status WHERE platform=? AND platform_video_id=? LIMIT 1`, [platform, videoId], 1);
      return rows.map(row => ({ ...row, updatedAt: new Date(row.updatedAt) }));
    },
  };
}
