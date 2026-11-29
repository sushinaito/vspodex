import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/components/i18n-provider';
import type { ClipCardRow } from '@/lib/clips/queries';
import { WATCH_CLIPS_INITIAL_LIMIT, WatchClipsList } from './_clips-list';

vi.mock('@/components/clips/clip-card', () => ({
  ClipCard: ({ clip }: { clip: ClipCardRow }) => <article>{clip.title}</article>,
}));

function clip(index: number): ClipCardRow {
  return {
    id: `clip-${index}`,
    platformVideoId: `video-${index}`,
    title: `Clip ${index}`,
    thumbnailUrl: null,
    durationSeconds: 30,
    isShort: false,
    publishedAt: '2026-07-28T00:00:00.000Z',
    language: 'en',
    clipChannel: {
      id: `channel-${index}`,
      displayName: `Clipper ${index}`,
      avatarUrl: null,
      platformChannelId: `UC${index}`,
    },
    source: null,
    talents: [],
  };
}

function render(clips: ClipCardRow[], blockedClipIds: string[] = []): string {
  return renderToStaticMarkup(
    <I18nProvider locale="en">
      <WatchClipsList
        clips={clips}
        signedIn={false}
        favoriteIds={[]}
        blockedClipIds={blockedClipIds}
        blockedChannelIds={[]}
      />
    </I18nProvider>,
  );
}

describe('WatchClipsList', () => {
  it('renders no more than five clips initially and offers Show more', () => {
    const html = render(Array.from({ length: 6 }, (_, index) => clip(index + 1)));

    for (let index = 1; index <= WATCH_CLIPS_INITIAL_LIMIT; index += 1) {
      expect(html).toContain(`Clip ${index}`);
    }
    expect(html).not.toContain('Clip 6');
    expect(html).toContain('Show more');
    expect(html).toContain('aria-expanded="false"');
  });

  it('does not offer Show more when five or fewer visible clips remain', () => {
    const clips = Array.from({ length: 6 }, (_, index) => clip(index + 1));
    const html = render(clips);
    const withOneBlocked = render(clips, ['clip-1']);

    expect(html).toContain('Show more');
    expect(withOneBlocked).not.toContain('Show more');
    expect(withOneBlocked).toContain('Clip 6');
  });
});
