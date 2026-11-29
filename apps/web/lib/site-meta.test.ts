import { afterEach, describe, expect, it, vi } from 'vitest';
import { translate } from './i18n';
import {
  getEntryOpenGraph,
  getOrganizationJsonLd,
  getSiteSocialAlt,
  getSocialImagePath,
  getWebSiteJsonLd,
  SITE_NAME,
  SOCIAL_IMAGE_SIZE,
} from './site-meta';
import { generateMetadata as generateLocaleLayoutMetadata } from '@/app/[locale]/layout';

// Failure modes documented before implementation:
// 1. Layout and entry pages referenced /opengraph-image (English-only Worker route)
//    instead of static localized /brand/og-{zh-Hant,ja,en}.png via Workers ASSETS (0 CPU).
// 2. The home page published only WebSite markup; Organization + WebSite JSON-LD
//    give search engines the site's name, alternate names and logo. Alternate
//    names must be ones the site actually uses (review of #1674: no invented
//    "VspoDex Web").
// 3. zh-Hant /subtitles description lacked key search terms (ぶいすぽ/VSPO/中文字幕/雜談翻譯),
//    ja/en /subtitles must stay honest that tracks are zh-Hant only, and clips.metaDescription
//    lacked VSPO!/ぶいすぽっ！ across locales.

afterEach(() => vi.unstubAllEnvs());

describe('static localized OG brand image routing', () => {
  it('maps each locale to its static Workers ASSETS PNG (0 Worker CPU)', () => {
    expect(getSocialImagePath('zh-Hant')).toBe('/brand/og-zh-Hant.png');
    expect(getSocialImagePath('ja')).toBe('/brand/og-ja.png');
    expect(getSocialImagePath('en')).toBe('/brand/og-en.png');
    expect(getSocialImagePath('zh-Hans')).toBe('/brand/og-zh-Hant.png');
  });

  it.each([
    ['zh-Hant', '/brand/og-zh-Hant.png'],
    ['ja', '/brand/og-ja.png'],
    ['en', '/brand/og-en.png'],
    ['zh-Hans', '/brand/og-zh-Hant.png'],
  ] as const)('wires %s layout and getEntryOpenGraph to %s', async (locale, expectedImage) => {
    const og = getEntryOpenGraph(locale, { title: 'Test', description: 'Desc', url: `/${locale}` });
    expect(og.images).toEqual([
      expect.objectContaining({ url: expectedImage, ...SOCIAL_IMAGE_SIZE }),
    ]);

    const layoutMeta = await generateLocaleLayoutMetadata({ params: Promise.resolve({ locale }) });
    expect(layoutMeta.openGraph?.images).toEqual([
      expect.objectContaining({ url: expectedImage, ...SOCIAL_IMAGE_SIZE }),
    ]);
    expect(layoutMeta.twitter).toMatchObject({
      card: 'summary_large_image',
      images: [expectedImage],
    });
  });
});

describe('Organization + WebSite JSON-LD', () => {
  it.each(['zh-Hant', 'zh-Hans', 'ja', 'en'] as const)(
    'emits linked Organization and WebSite JSON-LD for %s naming www.vspodex.app',
    (locale) => {
      vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://www.vspodex.app');
      const org = getOrganizationJsonLd(locale);
      const site = getWebSiteJsonLd(locale);

      expect(org['@context']).toBe('https://schema.org');
      expect(org['@type']).toBe('Organization');
      expect(org['@id']).toBe('https://www.vspodex.app/#organization');
      expect(org.name).toBe(SITE_NAME);
      expect(org.url).toBe('https://www.vspodex.app/');
      expect(org.alternateName).toEqual(['vspodex.app', 'www.vspodex.app', getSiteSocialAlt(locale)]);
      expect(org.logo).toMatchObject({
        '@type': 'ImageObject',
        url: 'https://www.vspodex.app/brand/vspodex-mark-512.png',
      });
      expect(typeof org.description).toBe('string');
      expect((org.description as string).length).toBeGreaterThan(20);

      // Keep top-level @type: 'WebSite' so validation/seo-metadata/check-head.mjs stays green.
      expect(site['@context']).toBe('https://schema.org');
      expect(site['@type']).toBe('WebSite');
      expect(site['@id']).toBe('https://www.vspodex.app/#website');
      expect(site.name).toBe(SITE_NAME);
      expect(site.url).toBe('https://www.vspodex.app/');
      expect(site.alternateName).toEqual(org.alternateName);
      expect(JSON.stringify([org, site])).not.toContain('VspoDex Web');
      expect(site.publisher).toEqual({ '@id': 'https://www.vspodex.app/#organization' });
      expect(site.inLanguage).toBe(locale);
    },
  );
});

describe('multilingual SEO descriptions for subtitles and clips', () => {
  it('enriches zh-Hant subtitles description with high-intent keywords', () => {
    const desc = translate('zh-Hant', 'subtitles.description');
    expect(desc).toContain('ぶいすぽ');
    expect(desc).toContain('VSPO');
    expect(desc).toContain('中文字幕');
    expect(desc).toContain('雜談翻譯');
  });

  it('keeps ja and en subtitles descriptions honest that current tracks are zh-Hant', () => {
    const jaDesc = translate('ja', 'subtitles.description');
    expect(jaDesc).toContain('ぶいすぽ');
    expect(jaDesc).toMatch(/繁体字中国語|繁體中文/);

    const enDesc = translate('en', 'subtitles.description');
    expect(enDesc).toContain('VSPO!');
    expect(enDesc).toMatch(/Traditional Chinese|zh-Hant/i);
  });

  it.each(['zh-Hant', 'zh-Hans', 'ja', 'en'] as const)(
    'includes VSPO! / ぶいすぽっ！ in clips.metaDescription for %s',
    (locale) => {
      const desc = translate(locale, 'clips.metaDescription');
      expect(desc).toContain('ぶいすぽっ！');
      expect(desc).toContain('VSPO!');
    },
  );
});
