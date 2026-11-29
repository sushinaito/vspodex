import { describe, expect, it } from 'vitest';
import {
  MAX_WATCH_START_SECONDS,
  buildWatchShareUrl,
  buildXShareIntentUrl,
  shareableStartSeconds,
  watchShareHonoursTimestamp,
} from './share';

/**
 * Failure modes & expected outcomes for viral share helpers:
 * 1. `buildWatchShareUrl` must floor positive finite timestamps into `?t=<sec>`,
 *    strip stale `?t=` when timestamp is disabled/zero/invalid, and preserve clean paths.
 * 2. `buildXShareIntentUrl` must emit a valid `https://x.com/intent/tweet` URL with
 *    properly encoded text, url, and default `ぶいすぽ` hashtag (no double `#`).
 * 3. A `?t=` share must only be offered where the receiving page seeks to it:
 *    the watch page applies `startSeconds` to ended roster streams only. Clip
 *    and external-guest pages take no `startSeconds`, and live streams ignore
 *    `?t=`, so a timestamped link there would silently open at the start.
 */
describe('share URL helpers', () => {
  it('builds clean watch share URLs with optional floored timestamp', () => {
    expect(buildWatchShareUrl('https://www.vspodex.app/watch/youtube/dQw4w9WgXcQ?t=99', null))
      .toBe('https://www.vspodex.app/watch/youtube/dQw4w9WgXcQ');
    expect(buildWatchShareUrl('https://www.vspodex.app/watch/youtube/dQw4w9WgXcQ', 0))
      .toBe('https://www.vspodex.app/watch/youtube/dQw4w9WgXcQ');
    expect(buildWatchShareUrl('https://www.vspodex.app/watch/youtube/dQw4w9WgXcQ', -5))
      .toBe('https://www.vspodex.app/watch/youtube/dQw4w9WgXcQ');
    expect(buildWatchShareUrl('https://www.vspodex.app/watch/youtube/dQw4w9WgXcQ', Number.NaN))
      .toBe('https://www.vspodex.app/watch/youtube/dQw4w9WgXcQ');
    expect(buildWatchShareUrl('https://www.vspodex.app/watch/youtube/dQw4w9WgXcQ', 125.9))
      .toBe('https://www.vspodex.app/watch/youtube/dQw4w9WgXcQ?t=125');
  });

  it('keeps ?t= inside the range the watch page honours', () => {
    // The watch page clamps `?t=` to MAX_WATCH_START_SECONDS (24 h), so a
    // later position would open the recipient somewhere else.
    expect(MAX_WATCH_START_SECONDS).toBe(86_400);
    expect(shareableStartSeconds(86_400.7)).toBe(86_400);
    expect(shareableStartSeconds(86_401)).toBeNull();
    expect(shareableStartSeconds(0.5)).toBeNull();
    expect(buildWatchShareUrl('https://www.vspodex.app/watch/youtube/dQw4w9WgXcQ?t=9', 90_000))
      .toBe('https://www.vspodex.app/watch/youtube/dQw4w9WgXcQ');
    expect(buildWatchShareUrl('https://www.vspodex.app/watch/youtube/dQw4w9WgXcQ', 86_400))
      .toBe('https://www.vspodex.app/watch/youtube/dQw4w9WgXcQ?t=86400');
  });

  it('builds X/Twitter intent URLs with title, channel name, url, and #ぶいすぽ hashtag', () => {
    const href = buildXShareIntentUrl({
      url: 'https://www.vspodex.app/watch/youtube/dQw4w9WgXcQ?t=60',
      title: 'Apex Custom Scrim',
      channelName: '花芽すみれ',
    });
    const parsed = new URL(href);
    expect(parsed.origin).toBe('https://x.com');
    expect(parsed.pathname).toBe('/intent/tweet');
    expect(parsed.searchParams.get('url')).toBe('https://www.vspodex.app/watch/youtube/dQw4w9WgXcQ?t=60');
    expect(parsed.searchParams.get('text')).toContain('Apex Custom Scrim');
    expect(parsed.searchParams.get('text')).toContain('花芽すみれ');
    expect(parsed.searchParams.get('hashtags')).toBe('ぶいすぽ');
  });

  it('handles missing channelName and strips leading # from custom hashtags', () => {
    const href = buildXShareIntentUrl({
      url: 'https://www.vspodex.app/events#item-123',
      title: 'VSPO! FES Announcement',
      hashtags: ['#ぶいすぽ', 'VSPO'],
    });
    const parsed = new URL(href);
    expect(parsed.searchParams.get('text')).toBe('VSPO! FES Announcement');
    expect(parsed.searchParams.get('hashtags')).toBe('ぶいすぽ,VSPO');
  });

  it('offers ?t= only where the target watch page honours it', () => {
    expect(watchShareHonoursTimestamp({ kind: 'stream', status: 'ended' })).toBe(true);
    expect(watchShareHonoursTimestamp({ kind: 'stream', status: 'live' })).toBe(false);
    expect(watchShareHonoursTimestamp({ kind: 'stream', status: 'scheduled' })).toBe(false);
    expect(watchShareHonoursTimestamp({ kind: 'clip' })).toBe(false);
    expect(watchShareHonoursTimestamp({ kind: 'external', status: 'ended' })).toBe(false);
  });
});
