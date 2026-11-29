import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { I18nProvider } from '@/components/i18n-provider';
import type { ClipCardRow } from '@/lib/clips/queries';
import { ClipCard } from './clip-card';

describe('ClipCard', () => {
  it('renders an ISO-string publishedAt returned by an unstable_cache hit', () => {
    const clip: ClipCardRow = {
      id: 'clip-id',
      platformVideoId: 'clip-video',
      title: 'Cached clip',
      thumbnailUrl: null,
      durationSeconds: 42,
      isShort: false,
      // unstable_cache JSON-serializes Date fields even though the query's
      // source type is Date. This is the exact production watch-page shape.
      publishedAt: '2026-07-28T01:23:45.000Z',
      language: 'ja',
      clipChannel: {
        id: 'clip-channel-id',
        displayName: 'Clipper',
        avatarUrl: null,
        platformChannelId: 'UCxxxxxxxxxxxxxxxxxxxxxx',
      },
      source: null,
      talents: [],
    };

    expect(() =>
      renderToStaticMarkup(
        <I18nProvider locale="zh-Hant">
          <ClipCard clip={clip} signedIn={false} favorited={false} />
        </I18nProvider>,
      ),
    ).not.toThrow();
  });

  const baseClip = (): ClipCardRow => ({
    id: 'clip-id',
    platformVideoId: 'clip-video',
    title: 'Clip',
    thumbnailUrl: null,
    durationSeconds: 42,
    isShort: false,
    publishedAt: '2026-07-28T01:23:45.000Z',
    language: 'ja',
    clipChannel: {
      id: 'clip-channel-id',
      displayName: 'Clipper',
      avatarUrl: null,
      platformChannelId: 'UCxxxxxxxxxxxxxxxxxxxxxx',
    },
    source: null,
    talents: [],
  });

  const render = (clip: ClipCardRow, locale: 'ja' | 'en' | 'zh-Hant' = 'ja') =>
    renderToStaticMarkup(
      <I18nProvider locale={locale}>
        <ClipCard clip={clip} signedIn={false} favorited={false} />
      </I18nProvider>,
    );

  it('rewrites numbered RSS thumbnail hosts onto i.ytimg.com so CSP can load them', () => {
    const html = render({
      ...baseClip(),
      thumbnailUrl: 'https://i1.ytimg.com/vi/xhvd7bZobN8/hqdefault.jpg',
    });
    expect(html).toContain('https://i.ytimg.com/vi/xhvd7bZobN8/hqdefault.jpg');
    expect(html).not.toContain('i1.ytimg.com');
  });
});
