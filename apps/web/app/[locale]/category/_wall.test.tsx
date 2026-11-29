import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/components/i18n-provider';
import type { CategoryDirectoryRow } from '@/lib/streams/category-directory-types';
import { CategoryWall } from './_wall';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ prefetch: vi.fn() }),
}));

function game(
  value: string,
  overrides: Partial<CategoryDirectoryRow> = {},
): CategoryDirectoryRow {
  return {
    key: `game:${value.toLowerCase()}`,
    value,
    label: value,
    kind: 'game',
    streams: 1,
    live: 0,
    lastAt: null,
    boxArtUrl: null,
    thumbs: [],
    liveChannels: [],
    ...overrides,
  };
}

describe('CategoryWall', () => {
  it('shows a live category once instead of repeating it under All', () => {
    const html = renderToStaticMarkup(
      <I18nProvider locale="en">
        <CategoryWall
          rows={[
            game('Live Game', { live: 1 }),
            game('Archive Game'),
          ]}
        />
      </I18nProvider>,
    );

    expect(html.match(/ts-catwall-tile__link/g)).toHaveLength(2);
  });

  it('includes the localized stream unit beside a live category total', () => {
    const html = renderToStaticMarkup(
      <I18nProvider locale="zh-Hant">
        <CategoryWall rows={[game('GTA VI', { live: 1, streams: 10 })]} />
      </I18nProvider>,
    );
    expect(html).toContain('10 場直播');
  });
});
