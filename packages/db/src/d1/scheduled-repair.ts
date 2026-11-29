import type { AnyD1Database } from 'drizzle-orm/d1';

type Binding = Pick<AnyD1Database, 'prepare' | 'batch'>;
export interface ScheduledRepairRow extends Record<string, unknown> {
  id: string;
  channel_id: string;
  platform_video_id: string;
}
export interface ScheduledRepairResult {
  twitchSegmentsHidden: number;
  youtubeNoshowsHidden: number;
  upstreamGoneHidden: number;
}
const clock = "(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')";
const before = (interval: string) => `(strftime('%Y-%m-%dT%H:%M:%f',${clock},'${interval}') || '000Z')`;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const control = 'EXISTS(SELECT 1 FROM public__youtube_status_control WHERE id=1)';
const stale = (s: string) => `${s}.platform='youtube' AND ${s}.status='scheduled'
  AND ${s}.scheduled_start_at < ${before('-3 hours')}
  AND ((${s}.is_hidden=0 AND ${s}.updated_at < ${before('-6 hours')})
    OR (${s}.is_hidden=1 AND ${s}.hidden_reason='youtube_no_show'
      AND ${s}.updated_at < ${before('-24 hours')} AND ${s}.scheduled_start_at > ${before('-30 days')}))
  AND EXISTS(SELECT 1 FROM public__channel c WHERE c.id=${s}.channel_id AND c.is_active=1 AND c.review_status='approved')`;
// PostgreSQL LIKE is case-sensitive; SQLite LIKE is not. GLOB preserves the exact prefix.
const retire = `status='scheduled' AND is_hidden=0 AND hidden_reason IS NULL
  AND ((platform='twitch' AND platform_video_id GLOB 'schedule:*')
    OR (platform='youtube' AND scheduled_start_at < ${before('-7 days')}))`;

/** Project only the existing by-ID repair queue. LIMIT bounds the response,
 * while full-data read cost must be checked separately before activation.
 */
export async function selectStaleScheduled(binding: Binding, limit = 50): Promise<ScheduledRepairRow[]> {
  if (!Number.isInteger(limit) || limit < 0 || limit > 50) throw new Error('Invalid scheduled repair limit');
  if (!limit) return [];
  const result = await binding.prepare(`SELECT s.id,s.channel_id,s.platform_video_id FROM public__stream s
    WHERE ${stale('s')} ORDER BY s.scheduled_start_at DESC LIMIT ?`).bind(limit).all<ScheduledRepairRow>();
  if (!result.success || !Array.isArray(result.results) || result.results.length > limit
    || result.results.some((r: ScheduledRepairRow) => !uuid.test(r.id) || !uuid.test(r.channel_id) || typeof r.platform_video_id !== 'string')) {
    throw new Error('Unknown scheduled selection acknowledgement');
  }
  return result.results;
}

/** Native port of reconcile_scheduled_streams. D1 serializes the complete
 * batch, replacing PostgreSQL's channel/link/video/row locking protocol. The
 * control check and fresh visibility predicates run inside that transaction.
 * An unknown acknowledgement is propagated, never retried or treated as zero.
 */
export async function reconcileScheduledStreams(
  binding: Binding, attempted: readonly string[] | null, gone: readonly string[] | null,
): Promise<ScheduledRepairResult> {
  for (const ids of [attempted, gone]) {
    if (ids !== null && (!Array.isArray(ids) || ids.length > 50 || ids.some(id => typeof id !== 'string' || !uuid.test(id)))) {
      throw new Error('Invalid scheduled reconciliation batch');
    }
  }
  if ((attempted === null && gone !== null) || gone?.some(id => !attempted?.includes(id))) {
    throw new Error('Invalid scheduled reconciliation subset');
  }
  const statements = [binding.prepare('SELECT mode FROM public__youtube_status_control WHERE id=1')];
  if (attempted === null) {
    statements.push(binding.prepare(`UPDATE public__stream SET is_hidden=1,
      hidden_reason=CASE WHEN platform='youtube' THEN 'youtube_no_show' ELSE 'twitch_schedule_placeholder' END,
      updated_at=${clock}
      WHERE ${control} AND id IN (SELECT id FROM public__stream WHERE ${retire}
        ORDER BY scheduled_start_at NULLS FIRST,id LIMIT 200) AND ${retire} RETURNING platform`));
    statements.push(binding.prepare('SELECT changes() AS affected_count'));
  } else {
    statements.push(binding.prepare(`UPDATE public__stream AS s SET is_hidden=1,hidden_reason='upstream_gone',updated_at=${clock}
      WHERE (SELECT mode FROM public__youtube_status_control WHERE id=1)='legacy'
      AND s.id IN (SELECT value FROM json_each(?)) AND s.id IN (SELECT value FROM json_each(?))
      AND (s.hidden_reason IS NULL OR s.hidden_reason='youtube_no_show') AND ${stale('s')} RETURNING id`)
      .bind(JSON.stringify(gone ?? []), JSON.stringify(attempted)));
    statements.push(binding.prepare('SELECT changes() AS affected_count'));
    statements.push(binding.prepare(`UPDATE public__stream SET updated_at=${clock}
      WHERE ${control} AND id IN (SELECT value FROM json_each(?)) AND platform='youtube' AND status='scheduled' RETURNING id`)
      .bind(JSON.stringify(attempted)));
    statements.push(binding.prepare('SELECT changes() AS affected_count'));
  }
  const response = await binding.batch<Record<string, unknown>>(statements);
  if (!Array.isArray(response) || response.length !== statements.length
    || response.some(r => !r.success || !Array.isArray(r.results))
    || response[0]?.results.length !== 1 || !['legacy', 'fast', 'fallback', 'maintenance'].includes(String(response[0]?.results[0]?.mode))) {
    throw new Error('Unknown scheduled reconciliation acknowledgement or missing control');
  }
  const changed = response[1]?.results;
  if (!changed) throw new Error('Unknown scheduled reconciliation mutation acknowledgement');
  // Total meta.changes includes every auxiliary trigger write. Count the
  // direct UPDATE immediately inside the same batch instead of assuming a
  // fixed trigger multiplier. A truncated RETURNING array is not a receipt.
  const directCountMatches = (index: number, limit: number): boolean => {
    const mutation = response[index], receipt = response[index + 1];
    const count = mutation?.results.length, total = mutation?.meta.changes;
    return typeof count === 'number' && Number.isSafeInteger(count) && count <= limit
      && typeof total === 'number' && Number.isSafeInteger(total) && total >= count
      && receipt?.results.length === 1 && receipt.results[0]?.affected_count === count;
  };
  if (!directCountMatches(1, attempted === null ? 200 : 50)
    || (attempted === null ? changed.some((r: Record<string, unknown>) => !['youtube', 'twitch'].includes(String(r.platform)))
      : changed.some((r: Record<string, unknown>) => typeof r.id !== 'string' || !gone?.includes(r.id))
        || !directCountMatches(3, 50)
        || (response[3]?.results.some((r: Record<string, unknown>) => typeof r.id !== 'string' || !attempted.includes(r.id)) ?? true))) {
    throw new Error('Unknown scheduled reconciliation mutation acknowledgement');
  }
  return {
    twitchSegmentsHidden: attempted === null ? changed.filter((r: Record<string, unknown>) => r.platform === 'twitch').length : 0,
    youtubeNoshowsHidden: attempted === null ? changed.filter((r: Record<string, unknown>) => r.platform === 'youtube').length : 0,
    upstreamGoneHidden: attempted === null ? 0 : changed.length,
  };
}
