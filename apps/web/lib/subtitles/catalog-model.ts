export interface SubtitleQueueItem {
  platform: 'youtube' | 'twitch';
  videoId: string;
  title: string;
  thumbnailUrl: string | null;
  slug: string;
  channelName: string;
  accent: string | null;
  stage: string;
  pct: number | null;
  updatedAt: string;
}
export interface SubtitleQueueSnapshot {
  items: SubtitleQueueItem[];
  total: number;
  asOf: string;
}
export const SUBTITLE_STALE_MS = 45 * 60_000;
export const SUBTITLE_STAGES = ['downloading', 'asr', 'translating'] as const;
export function subtitleJobDisplay(item: SubtitleQueueItem, now: number) {
  const age = now - Date.parse(item.updatedAt);
  const stale = !Number.isFinite(age) || age >= SUBTITLE_STALE_MS;
  const index = stale ? -1 : SUBTITLE_STAGES.findIndex((stage) => stage === item.stage);
  return { stale, index, pct: index >= 0 && item.pct != null && Number.isFinite(item.pct)
    ? Math.max(0, Math.min(100, item.pct)) : null };
}
