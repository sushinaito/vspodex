import { describe, expect, it, vi, afterEach } from 'vitest';
import { getRouteAlternates } from './site-meta';
import { getLocalizedChannel, getLocalizedEntry, SEO_ENTRY_PATHS, SEO_ENTRY_LOCALES } from './seo-entry-routes.mjs';
import sitemap from '../app/sitemap';
import { buildTempUncacheCdnHeaders } from './cdn-temp-uncache-headers.mjs';

afterEach(() => vi.unstubAllEnvs());

describe('limited multilingual search discovery', () => {
  it('publishes exactly 21 unique self-canonical entries (including /events) with reciprocal language URLs', () => {
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://www.vspodex.app');
    const entries = sitemap();
    expect(entries).toHaveLength(21);
    expect(new Set(entries.map((entry) => entry.url)).size).toBe(21);
    expect(SEO_ENTRY_PATHS).toContain('/events');
    for (const entry of entries) {
      const parsed = getLocalizedEntry(new URL(entry.url).pathname)!;
      const metadata = getRouteAlternates(parsed.path, parsed.locale as 'en' | 'ja' | 'zh-Hant');
      expect(new URL(metadata.canonical, 'https://www.vspodex.app').href).toBe(entry.url);
      expect(Object.keys(entry.alternates!.languages!)).toEqual(['zh-Hant', 'ja', 'en', 'x-default']);
      expect(Object.keys(metadata.languages!)).toEqual(Object.keys(entry.alternates!.languages!));
      for (const language of SEO_ENTRY_LOCALES) {
        expect(entries.some((other) => other.url === (entry.alternates!.languages as Record<string, string>)[language])).toBe(true);
      }
      expect(entry.lastModified).toBeUndefined();
    }
    expect(entries.some((entry) => /\/(?:watch|channel)\//.test(entry.url))).toBe(false);
  });

  it('publishes /events in zh-Hant/ja/en only and never zh-Hans', () => {
    const languages = {
      'zh-Hant': '/zh-Hant/events',
      ja: '/ja/events',
      en: '/en/events',
      'x-default': '/events',
    };
    for (const locale of SEO_ENTRY_LOCALES) {
      expect(getRouteAlternates('/events', locale as 'en' | 'ja' | 'zh-Hant')).toEqual({
        canonical: `/${locale}/events`,
        languages,
      });
      expect(getLocalizedEntry(`/${locale}/events`)).toEqual({ locale, path: '/events' });
    }
    expect(getRouteAlternates('/events', 'zh-Hans')).toEqual({ canonical: '/events' });
    expect(getLocalizedEntry('/zh-Hans/events')).toBeNull();
  });

  it('does not publish translated archive, account, or Simplified Chinese variants', () => {
    for (const path of ['/watch/youtube/abc', '/channel/test/playlists', '/settings', '/channels/chat', '/songs']) {
      expect(getRouteAlternates(path, 'en')).toEqual({ canonical: path });
    }
    expect(getRouteAlternates('/music', 'zh-Hans')).toEqual({ canonical: '/music' });
    expect(getRouteAlternates('/channel/test', 'zh-Hans')).toEqual({ canonical: '/channel/test' });
    expect(getLocalizedEntry('/en/channels/chat')).toBeNull();
    expect(getLocalizedEntry('/en/music/artist/test')).toBeNull();
    // Channel profiles are published languages but not sitemap entries.
    expect(getLocalizedEntry('/ja/channel/test')).toBeNull();
  });

  // Owner decision 2026-10-11: member-name searches from Japan land on channel
  // profiles, which Googlebot only ever saw in the negotiated zh-Hant UI.
  it('publishes channel profiles in the three entry languages, outside the sitemap', () => {
    const languages = {
      'zh-Hant': '/zh-Hant/channel/kaga-sumire',
      ja: '/ja/channel/kaga-sumire',
      en: '/en/channel/kaga-sumire',
      'x-default': '/channel/kaga-sumire',
    };
    for (const locale of SEO_ENTRY_LOCALES) {
      expect(getRouteAlternates('/channel/kaga-sumire', locale as 'en' | 'ja' | 'zh-Hant')).toEqual({
        canonical: `/${locale}/channel/kaga-sumire`,
        languages,
      });
    }
    expect(getRouteAlternates('/channel/kaga-sumire')).toEqual({ canonical: '/channel/kaga-sumire' });
    expect(getLocalizedChannel('/ja/channel/kaga-sumire')).toEqual({ locale: 'ja', path: '/channel/kaga-sumire' });
    for (const path of [
      '/zh-Hans/channel/kaga-sumire', '/ja/channel', '/ja/channel/', '/ja/channel/kaga-sumire/',
      '/ja/channel/kaga-sumire/playlists', '/jp/channel/kaga-sumire', '/channel/kaga-sumire',
    ]) {
      expect(getLocalizedChannel(path), path).toBeNull();
    }
  });

  it('caches localized channel profiles exactly like the negotiated profile', () => {
    const rules = buildTempUncacheCdnHeaders();
    const direct = rules.find((rule) => rule.source === '/:locale(zh-Hant|ja|en)/channel/:slug')!;
    const negotiated = rules.find((rule) => rule.source === '/channel/:slug')!;
    expect(direct).toBeDefined();
    expect(direct.missing).toEqual(negotiated.missing);
    expect(direct.headers).toEqual(negotiated.headers);
    expect(rules.some((rule) => /^\/:locale\([^)]*\)\/channel\/:slug\/./.test(rule.source))).toBe(false);
  });

  it('mirrors existing filter guards on the six safe CDN routes and excludes Music', () => {
    const rules = buildTempUncacheCdnHeaders();
    for (const path of SEO_ENTRY_PATHS.filter((value) => value !== '/music')) {
      const locales = path.startsWith('/streams') || path === '/events' ? 'zh-Hant|zh-Hans|ja|en' : 'zh-Hant|ja|en';
      const source = `/:locale(${locales})${path === '/' ? '' : path}`;
      const direct = rules.find((rule) => rule.source === source)!;
      // `/streams` also has a localized `has`-pinned recent twin;
      // match the bare rule on both sides.
      const negotiated = rules.find((rule) => rule.source === path && !('has' in rule))!;
      expect(direct, source).toBeDefined();
      expect(direct.missing).toEqual(negotiated.missing);
      expect(direct.headers).toEqual(negotiated.headers);
    }
    expect(rules.some((rule) => rule.source.includes('music'))).toBe(false);
  });
});
