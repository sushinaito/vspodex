import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/components/i18n-provider';
import type { ClipLanguageParam } from '@/lib/clips/filters';
import type { ClipCardRow } from '@/lib/clips/queries';
import { WatchClipsPanel } from './_clips-panel';

vi.mock('@/components/clips/clip-card', () => ({
  ClipCard: ({ clip }: { clip: ClipCardRow }) => <article>{clip.title}</article>,
}));

// ClipFilterSelect calls useRouter for its URL-state mode (the /clips feed).
// This panel never navigates, but the hook still runs, and there is no router
// context in a bare renderToStaticMarkup.
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

function clip(index: number, overrides: Partial<ClipCardRow> = {}): ClipCardRow {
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
    ...overrides,
  };
}

function render(
  clips: ClipCardRow[],
  initialLanguage: ClipLanguageParam = 'all',
  blockedClipIds: string[] = [],
): string {
  return renderToStaticMarkup(
    <I18nProvider locale="en">
      <WatchClipsPanel
        clips={clips}
        signedIn={false}
        favoriteIds={[]}
        blockedClipIds={blockedClipIds}
        blockedChannelIds={[]}
        initialLanguage={initialLanguage}
      />
    </I18nProvider>,
  );
}

describe('WatchClipsPanel', () => {

  it('renders only clips matching the initial language', () => {
    const html = render([clip(1, { language: 'ja' }), clip(2, { language: 'en' })], 'ja');

    expect(html).toContain('Clip 1');
    expect(html).not.toContain('Clip 2');
  });

  it('keeps the control and an empty note when the filter matches nothing', () => {
    const html = render([clip(1, { language: 'ja' })], 'ko');

    expect(html).toContain('No clips match these filters.');
    expect(html).toContain('aria-label="Clip filters"');
    expect(html).not.toContain('Clip 1');
  });

  it('renders nothing at all when every clip is blocked', () => {
    expect(render([clip(1)], 'all', ['clip-1'])).toBe('');
  });
});
