import { currentQueryAbortSignal } from '@tsukimi/db';
import { withD1YouTubeCommit } from '@tsukimi/db/d1';
import type { NativeWebBinding } from '@/lib/db/native-web-context';

interface CollabRow {
  channelId: string;
  slug: string;
  displayName: string;
  avatarUrl: string | null;
  aliases: string[] | null;
  platform: 'youtube' | 'twitch' | null;
  platformChannelId: string | null;
  platformHandle: string | null;
}
interface LiveRow {
  id: string;
  platform: 'youtube' | 'twitch';
  platformVideoId: string;
  title: string;
  thumbnailUrl: string | null;
  concurrentViewers: number | null;
  channelId: string;
  channelSlug: string;
  channelDisplayName: string;
  channelAvatarUrl: string | null;
  channelPlatformHandle: string | null;
}
const encoder = new TextEncoder();
/** Projected reads only; request ownership is enforced by the injected binding. */
export function createD1CoreStreamReadStore(binding: NativeWebBinding) {
  async function read<T>(sql: string, maxRows: number): Promise<T[]> {
    const receipts = await withD1YouTubeCommit(5000,
      () => binding.batch([binding.prepare(sql)]), currentQueryAbortSignal());
    const receipt = receipts?.[0];
    if (!Array.isArray(receipts) || receipts.length !== 1 || receipt?.success !== true
      || !Array.isArray(receipt.results) || receipt.results.length > maxRows
      || encoder.encode(JSON.stringify(receipts)).length > 2 * 1024 * 1024
      || !Number.isSafeInteger(receipt.meta?.rows_read) || receipt.meta.rows_read < 0
      || receipt.meta.rows_written !== 0
      || !Number.isSafeInteger(receipt.meta?.size_after) || receipt.meta.size_after < 0) {
      throw new Error('Invalid native core stream read receipt');
    }
    return receipt.results as T[];
  }
  return {
    async collabRoster(): Promise<CollabRow[]> {
      const rows = await read<Omit<CollabRow, 'aliases'> & { aliases: string | null }>(`
        SELECT c.id AS channelId, c.slug, c.display_name AS displayName,
          c.avatar_url AS avatarUrl, c.aliases, l.platform,
          l.platform_channel_id AS platformChannelId, l.platform_handle AS platformHandle
        FROM public__channel c LEFT JOIN public__channel_platform_link l ON l.channel_id=c.id
        WHERE c.is_active=1 AND c.review_status='approved'
      `, 100000);
      return rows.map(row => ({ ...row, aliases: row.aliases == null ? null : JSON.parse(row.aliases) as string[] }));
    },
    liveSlots(): Promise<LiveRow[]> {
      return read<LiveRow>(`
        SELECT s.id, s.platform, s.platform_video_id AS platformVideoId, s.title,
          s.thumbnail_url AS thumbnailUrl, s.concurrent_viewers AS concurrentViewers,
          c.id AS channelId, c.slug AS channelSlug, c.display_name AS channelDisplayName,
          c.avatar_url AS channelAvatarUrl, l.platform_handle AS channelPlatformHandle
        FROM public__stream s JOIN public__channel c ON c.id=s.channel_id
        LEFT JOIN public__channel_platform_link l ON l.channel_id=c.id AND l.platform=s.platform
        WHERE s.status='live' AND s.is_hidden=false AND c.is_active=1 AND c.review_status='approved'
          AND (s.platform<>'twitch' OR s.platform_video_id NOT GLOB 'schedule:*')
        ORDER BY s.concurrent_viewers DESC NULLS FIRST, s.actual_start_at ASC NULLS LAST LIMIT 24
      `, 24);
    },
  };
}
