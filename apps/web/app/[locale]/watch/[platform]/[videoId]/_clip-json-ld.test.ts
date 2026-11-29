import { describe, expect, it } from 'vitest';
import type { ClipWatchData } from '@/lib/clips/queries';
import { buildClipVideoJsonLd } from './_clip-json-ld';

const clip = (over: Partial<ClipWatchData> = {}): ClipWatchData => ({
  id: 'clip-1',
  platform: 'youtube',
  platformVideoId: 'abc_DEF-123',
  title: '切り抜きタイトル',
  description: '説明文',
  thumbnailUrl: 'https://i.ytimg.com/vi/abc_DEF-123/maxresdefault.jpg',
  durationSeconds: 3725,
  isShort: false,
  publishedAt: new Date('2026-10-20T03:04:05.000Z'),
  licenseNumber: null,
  clipChannel: { id: 'cc-1', displayName: '切り抜き師', avatarUrl: null, platformChannelId: 'UCclipper' },
  source: null,
  talents: [],
  ...over,
});

// Google's video rich results require name, thumbnailUrl and uploadDate.
// Search Console reported 40 clip watch pages as "No thumbnail URL provided"
// because the clip page emitted no VideoObject at all.
describe('clip VideoObject JSON-LD', () => {
  it('carries the fields Google requires, plus the embed and page URLs', () => {
    const ld = buildClipVideoJsonLd(clip(), 'https://www.vspodex.app/watch/youtube/abc_DEF-123');
    expect(ld).toMatchObject({
      '@context': 'https://schema.org',
      '@type': 'VideoObject',
      name: '切り抜きタイトル',
      description: '説明文',
      thumbnailUrl: 'https://i.ytimg.com/vi/abc_DEF-123/maxresdefault.jpg',
      uploadDate: '2026-10-20T03:04:05.000Z',
      duration: 'PT1H2M5S',
      contentUrl: 'https://www.youtube.com/watch?v=abc_DEF-123',
      embedUrl: 'https://www.youtube.com/embed/abc_DEF-123',
      url: 'https://www.vspodex.app/watch/youtube/abc_DEF-123',
      author: { '@type': 'Person', name: '切り抜き師' },
    });
    expect((ld?.author as { url: string }).url).toMatch(/\/clips\/channel\/UCclipper$/);
  });

  it('falls back to the YouTube thumbnail when the clip row has none', () => {
    const ld = buildClipVideoJsonLd(clip({ thumbnailUrl: null }), 'https://x/watch/youtube/abc_DEF-123');
    expect(ld?.thumbnailUrl).toBe('https://i.ytimg.com/vi/abc_DEF-123/hqdefault.jpg');
  });

  it('accepts a cached ISO string date and omits an unknown one', () => {
    const cached = clip({ publishedAt: '2026-10-21T00:00:00.000Z' as unknown as Date });
    expect(buildClipVideoJsonLd(cached, 'u')?.uploadDate).toBe('2026-10-21T00:00:00.000Z');
    expect(buildClipVideoJsonLd(clip({ publishedAt: null }), 'u')).not.toHaveProperty('uploadDate');
  });

  it('treats blank strings as missing, and emits nothing without a usable name', () => {
    const ld = buildClipVideoJsonLd(
      clip({ thumbnailUrl: '  ', description: ' \n', clipChannel: { id: 'cc', displayName: ' ', avatarUrl: null, platformChannelId: 'UCx' } }),
      'u',
    );
    expect(ld?.thumbnailUrl).toBe('https://i.ytimg.com/vi/abc_DEF-123/hqdefault.jpg');
    expect(ld?.description).toBe('切り抜きタイトル');
    expect(ld).not.toHaveProperty('author');
    expect(buildClipVideoJsonLd(clip({ title: '   ' }), 'u')).toBeNull();
  });

  it('uses the title when there is no description, and drops unknown duration and author', () => {
    const ld = buildClipVideoJsonLd(
      clip({ description: null, durationSeconds: null, clipChannel: { id: 'cc', displayName: null, avatarUrl: null, platformChannelId: 'UCx' } }),
      'u',
    );
    expect(ld?.description).toBe('切り抜きタイトル');
    expect(ld).not.toHaveProperty('duration');
    expect(ld).not.toHaveProperty('author');
    expect(buildClipVideoJsonLd(clip({ durationSeconds: 0 }), 'u')).not.toHaveProperty('duration');
    expect(buildClipVideoJsonLd(clip({ durationSeconds: 45 }), 'u')?.duration).toBe('PT45S');
  });
});
