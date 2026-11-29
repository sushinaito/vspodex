import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/components/i18n-provider';
import { ConsoleGrid } from './grid';
import type { ConsoleStreamRow } from './types';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ prefetch: vi.fn(), push: vi.fn() }),
  usePathname: () => '/',
}));
vi.mock('@/components/auth/viewer-provider', () => ({
  useViewer: () => ({ ready: true, supabaseUserId: null, profile: null, profileReady: true }),
}));
vi.mock('@/components/auth/favorites-provider', () => ({
  useFavorites: () => ({ favoriteIds: new Set<string>() }),
}));
vi.mock('./queue-provider', () => ({
  usePlaylist: () => ({ canSave: false, isSaved: () => false }),
}));
vi.mock('@/components/local-time', () => ({
  LocalTime: ({ mode, date }: { mode?: string; date: string }) => (
    <time data-mode={mode ?? 'auto'} dateTime={date}>{mode}</time>
  ),
}));

const upcomingRow: ConsoleStreamRow = {
  id: 'up-1',
  platform: 'youtube',
  platformVideoId: 'vid-up-1',
  title: 'Upcoming stream',
  status: 'scheduled',
  thumbnailUrl: null,
  actualStartAt: null,
  actualEndAt: null,
  scheduledStartAt: '2026-11-23T12:00:00.000Z',
  concurrentViewers: null,
  game: null,
  channel: {
    id: 'ch-1',
    slug: 'member-1',
    displayName: 'Member 1',
    avatarUrl: null,
    country: 'JP',
    accentColor: null,
  },
};

describe('ConsoleGrid upcoming timestamp deduplication', () => {
  it('keeps exact datetime on the thumbnail badge and uses relative mode in CardTime', () => {
    const html = renderToStaticMarkup(
      <I18nProvider locale="en">
        <ConsoleGrid
          variant="upcoming"
          rows={[upcomingRow]}
          renderedAtMs={Date.parse('2026-11-22T12:00:00.000Z')}
        />
      </I18nProvider>,
    );
    expect(html).toContain('class="ts-cs-card__time"><time data-mode="datetime"');
    expect(html).toContain('class="ts-cs-card__metaitem"><time data-mode="relative"');
    expect(html).not.toContain('class="ts-cs-card__metaitem"><time data-mode="datetime"');
  });
});
