import type { AnyD1Database } from 'drizzle-orm/d1';
import { withD1YouTubeCommit } from './youtube-admission';
import { CLIP_D1_BUDGET_MS } from './clip-worker';
type Binding = Pick<AnyD1Database, 'prepare' | 'batch'>;
const clock = "(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const candidates = `SELECT cv.id,cv.published_at,cv.source_platform,cv.source_platform_video_id,s.id AS stream_id,s.channel_id
 FROM public__clip_video cv JOIN public__stream s ON s.platform=cv.source_platform AND s.platform_video_id=cv.source_platform_video_id
 WHERE cv.source_stream_id IS NULL ORDER BY cv.created_at,cv.id LIMIT ?`;

/** Same post-join limit as the PostgreSQL data-modifying CTE. D1 serializes
 * both statements as one transaction: the first changes only talent links,
 * so the second sees the same candidate set, without a private command table.
 */
export async function repairClipOrphans(binding: Binding, limit = 500, signal?: AbortSignal): Promise<number> {
  signal?.throwIfAborted(); const cap = Number.isFinite(limit) ? Math.max(0, Math.min(500, Math.floor(limit))) : 0; if (!cap) return 0;
  const response = await withD1YouTubeCommit(CLIP_D1_BUDGET_MS, async () => await binding.batch<{ id?: string }>([
    binding.prepare(`WITH candidates AS MATERIALIZED (${candidates})
    INSERT INTO public__clip_video_talent(clip_video_id,channel_id,is_primary,published_at)
    SELECT id,channel_id,1,published_at FROM candidates
    UNION SELECT c.id,sc.matched_channel_id,0,c.published_at FROM candidates c
      JOIN public__stream_collaborator sc ON sc.stream_id=c.stream_id
      WHERE sc.review_status='approved' AND sc.matched_channel_id IS NOT NULL AND sc.matched_channel_id<>c.channel_id
    ON CONFLICT DO NOTHING`).bind(cap),
    binding.prepare(`WITH candidates AS MATERIALIZED (${candidates})
    UPDATE public__clip_video AS cv SET source_stream_id=c.stream_id,source_channel_id=c.channel_id,
      attribution_method='description-link',updated_at=${clock}
    FROM candidates c WHERE cv.id=c.id AND cv.source_stream_id IS NULL
      AND cv.source_platform=c.source_platform AND cv.source_platform_video_id=c.source_platform_video_id
    RETURNING id`).bind(cap),
  ]), signal);
  if (response.length !== 2 || response.some((r: { success?: boolean }) => !r.success) || !Array.isArray(response[1]?.results)
    || response[1].results.length > cap || response[1].meta?.changes !== response[1].results.length
    || response[1].results.some((r: { id?: string }) => !r.id || !uuid.test(r.id))) throw new Error('Unknown clip repair acknowledgement');
  return response[1].results.length;
}

/** The title matcher acts on a bounded projected page. Recheck the exact
 * title/eligibility in both statements before restoring visibility or links;
 * concurrent editorial changes cannot be overwritten by stale title evidence.
 */
export async function restoreNamedClip(binding: Binding, input: { id: string; title: string; talents: readonly string[] }, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted(); if (!uuid.test(input.id) || typeof input.title !== 'string' || new TextEncoder().encode(input.title).byteLength > 262144
    || input.talents.length > 500 || input.talents.some(id => !uuid.test(id))) throw new Error('Invalid clip restoration input'); if (!input.talents.length) return false;
  const eligible = `id=? AND title=? AND status='hidden' AND source_channel_id IS NULL AND source_platform_video_id IS NOT NULL`;
  const response = await withD1YouTubeCommit(CLIP_D1_BUDGET_MS, async () => await binding.batch<{ id?: string }>([
    binding.prepare(`INSERT INTO public__clip_video_talent(clip_video_id,channel_id,is_primary,published_at)
    SELECT c.id,t.value,CASE WHEN t.key=0 THEN 1 ELSE 0 END,c.published_at
    FROM (SELECT id,published_at FROM public__clip_video WHERE ${eligible}) c CROSS JOIN json_each(?) t
    WHERE true ON CONFLICT DO NOTHING`).bind(input.id, input.title, JSON.stringify(input.talents)),
    binding.prepare(`UPDATE public__clip_video SET status='visible',updated_at=${clock} WHERE ${eligible} RETURNING id`).bind(input.id, input.title),
  ]), signal);
  if (response.length !== 2 || response.some((r: { success?: boolean }) => !r.success) || !Array.isArray(response[1]?.results)
    || response[1].results.length > 1 || response[1].meta?.changes !== response[1].results.length
    || response[1].results.some((r: { id?: string }) => r.id !== input.id)
    || (!response[1].results.length && response[0]?.meta?.changes !== 0)) throw new Error('Unknown clip restoration acknowledgement');
  return response[1].results.length === 1;
}
