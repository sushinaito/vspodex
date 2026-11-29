import { describe, expect, it } from 'vitest';
import { toPublicPathname } from './public-path';
import { pathToActive, isConsoleRoute } from '@/components/console/routes';

describe('toPublicPathname', () => {
  it('strips the internal locale segment middleware rewrites in', () => {
    expect(toPublicPathname('/en/channels')).toBe('/channels');
    expect(toPublicPathname('/ja/channel/shinomiya-runa')).toBe('/channel/shinomiya-runa');
    expect(toPublicPathname('/zh-Hant/streams/upcoming')).toBe('/streams/upcoming');
    expect(toPublicPathname('/zh-Hans/songs/abc')).toBe('/songs/abc');
  });

  it('maps a bare locale root to /', () => {
    expect(toPublicPathname('/en')).toBe('/');
    expect(toPublicPathname('/ja/')).toBe('/');
  });

  it('leaves unrewritten paths untouched', () => {
    // Account routes live in a URL-invisible route group, so middleware never
    // rewrites them and they arrive with no locale segment. A strip that
    // assumed a prefix was always present would move the bug onto these.
    expect(toPublicPathname('/settings')).toBe('/settings');
    expect(toPublicPathname('/favorites/live')).toBe('/favorites/live');
    expect(toPublicPathname('/admin/streams')).toBe('/admin/streams');
    expect(toPublicPathname('/')).toBe('/');
  });

  it('only strips a segment that is exactly a locale', () => {
    // Guards against a real route being eaten because it merely starts with
    // similar text.
    expect(toPublicPathname('/english/guide')).toBe('/english/guide');
    expect(toPublicPathname('/enterprise')).toBe('/enterprise');
    expect(toPublicPathname('/japan')).toBe('/japan');
  });

  it('drops query and hash', () => {
    expect(toPublicPathname('/en/channels?filter=live')).toBe('/channels');
    expect(toPublicPathname('/settings#theme')).toBe('/settings');
  });

  it('handles null and empty input', () => {
    expect(toPublicPathname(null)).toBe('');
    expect(toPublicPathname(undefined)).toBe('');
    expect(toPublicPathname('')).toBe('');
  });
});

describe('pathToActive across the rewrite boundary', () => {
  // The regression this guards: `usePathname()` reports the REWRITTEN path
  // during a server prerender and the PUBLIC one in the browser. When these
  // disagreed, the sidebar rendered nothing server-side and the full rail on
  // the client — no primary nav in the served HTML, and a React #418 that
  // threw away the server render.
  const cases: Array<[string, string]> = [
    ['/', '/en'],
    ['/channels', '/en/channels'],
    ['/channel/shinomiya-runa', '/ja/channel/shinomiya-runa'],
    ['/clips', '/en/clips'],
    ['/songs', '/en/songs'],
    ['/music', '/ja/music'],
    ['/category', '/en/category'],
    ['/streams', '/en/streams'],
    ['/streams/upcoming', '/en/streams/upcoming'],
    ['/search', '/en/search'],
  ];

  it.each(cases)('resolves %s and its rewritten form identically', (publicPath, rewritten) => {
    expect(pathToActive(rewritten)).toBe(pathToActive(publicPath));
    expect(pathToActive(publicPath)).not.toBeNull();
    expect(isConsoleRoute(rewritten)).toBe(isConsoleRoute(publicPath));
  });

  it('still resolves account routes, which are never rewritten', () => {
    expect(pathToActive('/settings')).toBe('settings');
    expect(pathToActive('/favorites')).toBe('following');
    expect(pathToActive('/playlist')).toBe('playlist');
    expect(pathToActive('/notes')).toBe('notes');
    expect(pathToActive('/history')).toBe('history');
  });
});
