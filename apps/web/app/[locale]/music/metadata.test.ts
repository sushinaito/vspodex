import { describe, expect, it, vi } from 'vitest';
import { translate } from '@/lib/i18n';

// Failure mode documented before implementation:
// /music hardcoded `openGraph.url: '/music'` instead of `alternates.canonical`,
// used English-only `/opengraph-image`, and hardcoded zh-Hant `SITE_SOCIAL_ALT`.

vi.mock('@/lib/auth/session', () => ({ getSession: vi.fn() }));
vi.mock('@/lib/music/queries', () => ({ listMusicTracksForPicker: vi.fn(), getUserMusicPreference: vi.fn() }));
vi.mock('@/components/console/page-shell', () => ({ ConsolePageShell: 'ConsolePageShell' }));
vi.mock('./_music-picker-client', () => ({ MusicPickerClient: 'MusicPickerClient' }));

import { generateMetadata } from './page';

describe('/music canonical OpenGraph & localized static OG PNG', () => {
  it.each(['zh-Hant', 'ja', 'en'] as const)(
    'sets openGraph.url to the canonical /%s/music alternate and uses /brand/og-%s.png',
    async (locale) => {
      const metadata = await generateMetadata({ params: Promise.resolve({ locale }) });
      const title = translate(locale, 'nav.music');
      const fullTitle = `${title} ｜ VspoDex`;

      expect(metadata.alternates).toEqual({
        canonical: `/${locale}/music`,
        languages: {
          'zh-Hant': '/zh-Hant/music',
          ja: '/ja/music',
          en: '/en/music',
          'x-default': '/music',
        },
      });
      expect(metadata.openGraph).toMatchObject({
        title: fullTitle,
        url: `/${locale}/music`,
        type: 'website',
        images: [expect.objectContaining({ url: `/brand/og-${locale}.png`, width: 1200, height: 630 })],
      });
      expect(metadata.twitter).toMatchObject({
        card: 'summary_large_image',
        title: fullTitle,
        images: [`/brand/og-${locale}.png`],
      });
    },
  );

  it('uses unprefixed /music canonical and zh-Hant fallback OG PNG for zh-Hans', async () => {
    const metadata = await generateMetadata({ params: Promise.resolve({ locale: 'zh-Hans' }) });
    expect(metadata.alternates).toEqual({ canonical: '/music' });
    expect(metadata.openGraph).toMatchObject({
      url: '/music',
      images: [expect.objectContaining({ url: '/brand/og-zh-Hant.png' })],
    });
    expect(metadata.twitter).toMatchObject({
      images: ['/brand/og-zh-Hant.png'],
    });
  });
});
