// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { readCookieLocale } from './i18n-cookie';

function visit(path: string, cookie?: string) {
  window.history.replaceState(null, '', path);
  document.cookie = 'ts-locale=; Max-Age=0; Path=/';
  if (cookie !== undefined) document.cookie = `ts-locale=${cookie}; Path=/`;
}

describe('readCookieLocale', () => {
  afterEach(() => visit('/'));

  it('prefers the saved ts-locale cookie, even on an explicit-locale URL', () => {
    visit('/en/updates', 'ja');
    expect(readCookieLocale()).toBe('ja');
  });

  // Cookie-free explicit-locale pages (/en/updates, /ja/streams, …) no longer
  // get a Set-Cookie, so chrome above [locale] must follow the URL instead of
  // falling back to the site default (review of #1296).
  it.each([
    ['/en/updates', 'en'],
    ['/ja/updates', 'ja'],
    ['/zh-Hans/updates', 'zh-Hans'],
    ['/ja/streams/live', 'ja'],
    ['/en', 'en'],
  ])('follows the explicit URL locale without a cookie: %s', (path, locale) => {
    visit(path);
    expect(readCookieLocale()).toBe(locale);
  });

  it('ignores an invalid cookie in favour of the URL', () => {
    visit('/en/updates', 'fr');
    expect(readCookieLocale()).toBe('en');
  });

  it.each(['/updates', '/channels', '/english/page', '/EN/updates'])(
    'falls back to the site default when neither says otherwise: %s',
    (path) => {
      visit(path);
      expect(readCookieLocale()).toBe('zh-Hant');
    },
  );
});
