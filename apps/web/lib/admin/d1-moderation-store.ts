import { currentQueryAbortSignal } from '@tsukimi/db';
import { withD1YouTubeCommit } from '@tsukimi/db/d1';
import type { NativeWebBinding } from '@/lib/db/native-web-context';
import { nativePublicIdentity } from '@/lib/db/d1-public-read';

type Value = string | number | boolean | Date | null | undefined;
const encoder = new TextEncoder();
const scalar = (value: Value): string | number | null => value instanceof Date
  ? value.toISOString().replace(/\.(\d{3})Z$/, '.$1000Z') : typeof value === 'boolean' ? +value : value ?? null;
const columns: Record<string, string> = { reviewStatus: 'review_status', isActive: 'is_active', updatedAt: 'updated_at',
  isHidden: 'is_hidden', hiddenReason: 'hidden_reason', matchedChannelId: 'matched_channel_id', externalStreamerId: 'external_streamer_id',
  displayName: 'display_name', avatarUrl: 'avatar_url', slug: 'slug', description: 'description', country: 'country',
  primaryPlatform: 'primary_platform', bannerUrl: 'banner_url', mediaRefreshedAt: 'media_refreshed_at' };
/** Named admin-only operations; callers retain their existing session/role gate. */
export function createD1AdminModerationStore(binding: NativeWebBinding) {
  async function run(statements: Array<{ sql: string; params: Value[] }>, write: boolean) {
    const inputs = statements.map(s => ({ ...s, params: s.params.map(scalar) }));
    if (encoder.encode(JSON.stringify(inputs)).length > 65536) throw Error('Admin operation exceeds64KiB');
    return withD1YouTubeCommit(3000, async () => {
      const receipts = await binding.batch(inputs.map(s => binding.prepare(s.sql).bind(...s.params)));
      if (!Array.isArray(receipts) || receipts.length !== inputs.length || encoder.encode(JSON.stringify(receipts)).length > 131072
        || receipts.some(r => r?.success !== true || !Array.isArray(r.results)
          || !Number.isSafeInteger(r.meta?.rows_read) || r.meta.rows_read < 0
          || !Number.isSafeInteger(r.meta?.rows_written) || r.meta.rows_written < 0 || (!write && r.meta.rows_written !== 0)
          || !Number.isSafeInteger(r.meta?.size_after) || r.meta.size_after < 0
          || (write && (!Number.isSafeInteger(r.meta.changes) || r.meta.changes < r.results.length || (r.results.length === 0 && r.meta.changes !== 0) || r.meta.rows_written < r.results.length)))) {
        throw Error('Unknown admin operation acknowledgement; do not retry');
      }
      return receipts;
    }, currentQueryAbortSignal());
  }
  function entries(patch: Record<string, Value>) {
    return Object.entries(patch).filter(([, value]) => value !== undefined).map(([key, value]) => {
      if (!Object.hasOwn(columns, key)) throw Error('Invalid admin field');
      return [columns[key]!, value] as const;
    });
  }
  async function update(table: string, id: string, patch: Record<string, Value>) {
    const values = entries(patch);
    const receipts = await run([{ sql: `UPDATE ${table} SET ${values.map(([column]) => column + '=?').join(',')} WHERE id=? RETURNING id`,
      params: [...values.map(([, value]) => value), nativePublicIdentity(id)] }], true);
    const rows = receipts[0]!.results as { id: string }[];
    if (rows.length > 1 || rows.some(r => r?.id !== id.toLowerCase())) throw Error('Invalid admin update acknowledgement');
  }
  return {
    updateChannel: (id: string, patch: { reviewStatus?: 'approved' | 'rejected'; isActive?: boolean; updatedAt: Date }) => update('public__channel', id, patch),
    updateStream: (id: string, patch: { isHidden: boolean; hiddenReason: string | null; updatedAt: Date }) => update('public__stream', id, patch),
    updateCollaborator: (id: string, patch: { matchedChannelId?: string | null; externalStreamerId?: string | null; reviewStatus: 'approved' | 'rejected' }) => update('public__stream_collaborator', id,
      { ...patch, ...(patch.matchedChannelId ? { matchedChannelId: nativePublicIdentity(patch.matchedChannelId) } : {}), ...(patch.externalStreamerId ? { externalStreamerId: nativePublicIdentity(patch.externalStreamerId) } : {}) }),
    updateExternal: (id: string, patch: { reviewStatus?: 'approved' | 'rejected'; displayName?: string | null; avatarUrl?: string | null; updatedAt: Date }) => update('public__external_streamer', id, patch),
    async existingPlatform(platform: 'youtube' | 'twitch', account: string) {
      const receipts = await run([{ sql: 'SELECT l.channel_id AS channelId,c.slug AS channelSlug FROM public__channel_platform_link l LEFT JOIN public__channel c ON c.id=l.channel_id WHERE l.platform=? AND l.platform_channel_id=? LIMIT 1', params: [platform, account] }], false);
      return receipts[0]!.results as { channelId: string; channelSlug: string | null }[];
    },
    async uniqueSlug(base: string) {
      const candidates = Array.from({ length: 30 }, (_, i) => i === 0 ? base : `${base}-${i + 1}`);
      const receipts = await run([{ sql: 'SELECT slug FROM public__channel WHERE slug IN(SELECT value FROM json_each(?))', params: [JSON.stringify(candidates)] }], false);
      const occupied = new Set((receipts[0]!.results as { slug: string }[]).map(r => r.slug));
      return candidates.find(s => !occupied.has(s)) ?? `${base}-${Date.now().toString(36)}`;
    },
    async createChannel(patch: { slug: string; displayName: string; description: string | null; country: string | null; primaryPlatform: 'youtube' | 'twitch'; avatarUrl: string | null; bannerUrl: string | null; mediaRefreshedAt?: Date; reviewStatus: 'pending' },
      account: { platform: 'youtube' | 'twitch'; platformChannelId: string; platformHandle: string | null }) {
      const id = crypto.randomUUID(), linkId = crypto.randomUUID(), values = entries(patch);
      const receipts = await run([
        { sql: `INSERT INTO public__channel(id,${values.map(([column]) => column).join(',')})VALUES(?,${values.map(() => '?').join(',')})RETURNING id,slug`, params: [id, ...values.map(([, value]) => value)] },
        { sql: 'INSERT INTO public__channel_platform_link(id,channel_id,platform,platform_channel_id,platform_handle)VALUES(?,?,?,?,?)RETURNING id', params: [linkId, id, account.platform, account.platformChannelId, account.platformHandle] },
      ], true);
      const channel = receipts[0]!.results as { id: string; slug: string }[], links = receipts[1]!.results as { id: string }[];
      if (channel.length !== 1 || channel[0]?.id !== id || channel[0]?.slug !== patch.slug || links.length !== 1 || links[0]?.id !== linkId) throw Error('Unknown channel creation acknowledgement');
      return channel[0];
    },
  };
}
