import { describe, expect, it } from 'vitest';
import { subtitleJobDisplay, SUBTITLE_STALE_MS, type SubtitleQueueItem } from './catalog-model';
const now = Date.parse('2026-09-14T02:00:00Z');
const job: SubtitleQueueItem = { platform: 'youtube', videoId: 'demo', title: 'Demo', thumbnailUrl: null,
  slug: 'demo', channelName: 'Demo', accent: null, stage: 'translating', pct: 60, updatedAt: new Date(now).toISOString() };
describe('subtitle queue truth', () => {
  it('drops the percentage at the stale boundary, including after a failed refresh', () => {
    expect(subtitleJobDisplay(job, now + SUBTITLE_STALE_MS - 1)).toMatchObject({ index: 2, pct: 60 });
    expect(subtitleJobDisplay(job, now + SUBTITLE_STALE_MS)).toEqual({ stale: true, index: -1, pct: null });
  });
  it('does not invent a percentage for indeterminate, queued or unknown work', () => {
    expect(subtitleJobDisplay({ ...job, pct: null }, now).pct).toBeNull();
    expect(subtitleJobDisplay({ ...job, stage: 'queued' }, now).pct).toBeNull();
    expect(subtitleJobDisplay({ ...job, stage: 'future_stage' }, now).index).toBe(-1);
  });
});
