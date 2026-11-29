// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EntryLanguageLinks } from './entry-language-links';
import { I18nProvider } from './i18n-provider';
import { ThemeScript } from './theme-script';

const state = vi.hoisted(() => ({ pathname: '/en/channels' }));
vi.mock('next/navigation', () => ({ usePathname: () => state.pathname }));
vi.mock('next/link', () => ({ default: ({ prefetch, ...props }: Record<string, unknown>) => { void prefetch; return <a {...props} />; } }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(() => {
  document.cookie = 'ts-locale=; Max-Age=0; Path=/';
  document.documentElement.lang = 'zh-Hant';
  window.history.replaceState({}, '', '/');
});

describe('entry language controls', () => {
  it('persists a direct URL language and offers the same page in the other languages', async () => {
    state.pathname = '/ja/channels';
    window.history.replaceState({}, '', '/ja/channels');
    document.cookie = 'ts-locale=en; Path=/';
    const host = document.createElement('div');
    const root = createRoot(host);
    await act(async () => root.render(<I18nProvider locale="ja"><EntryLanguageLinks /></I18nProvider>));
    expect(document.documentElement.lang).toBe('ja');
    expect(document.cookie).toContain('ts-locale=ja');
    expect([...host.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual(['/zh-Hant/channels', '/ja/channels', '/en/channels']);
    expect(host.querySelector('[aria-current="page"]')?.textContent).toBe('日本語');
    await act(async () => root.unmount());
  });

  it('does not treat an internal rewrite as an explicit user language choice', async () => {
    state.pathname = '/ja/channels';
    window.history.replaceState({}, '', '/channels');
    document.cookie = 'ts-locale=en; Path=/';
    const root = createRoot(document.createElement('div'));
    await act(async () => root.render(<I18nProvider locale="ja"><EntryLanguageLinks /></I18nProvider>));
    expect(document.cookie).toContain('ts-locale=en');
    await act(async () => root.unmount());
  });

  it('executes the first-paint script with URL language taking precedence over the cookie', () => {
    window.history.replaceState({}, '', '/en/music');
    document.cookie = 'ts-locale=ja; Path=/';
    const script = ThemeScript().props.dangerouslySetInnerHTML.__html;
    window.eval(script);
    expect(document.documentElement.lang).toBe('en');
  });
});


describe('channel profile language continuity', () => {
  // Published languages since 2026-10-11: a search visitor landing on
  // /ja/channel/<slug> keeps Japanese on the next unprefixed page, and the
  // profile links its own language twins (crawlable alongside hreflang).
  it('persists a direct profile language and offers the profile in the other languages', async () => {
    state.pathname = '/ja/channel/kaga-sumire';
    window.history.replaceState({}, '', '/ja/channel/kaga-sumire');
    document.cookie = 'ts-locale=en; Path=/';
    const host = document.createElement('div');
    const root = createRoot(host);
    await act(async () => root.render(<I18nProvider locale="ja"><EntryLanguageLinks /></I18nProvider>));
    expect(document.documentElement.lang).toBe('ja');
    expect(document.cookie).toContain('ts-locale=ja');
    expect([...host.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual([
      '/zh-Hant/channel/kaga-sumire', '/ja/channel/kaga-sumire', '/en/channel/kaga-sumire',
    ]);
    expect(host.querySelector('[aria-current="page"]')?.textContent).toBe('日本語');
    await act(async () => root.unmount());
  });

  it('neither persists nor links languages on a profile sub-page', async () => {
    state.pathname = '/ja/channel/kaga-sumire/playlists';
    window.history.replaceState({}, '', state.pathname);
    document.cookie = 'ts-locale=en; Path=/';
    const host = document.createElement('div');
    const root = createRoot(host);
    await act(async () => root.render(<I18nProvider locale="ja"><EntryLanguageLinks /></I18nProvider>));
    expect(document.cookie).toContain('ts-locale=en');
    expect(host.querySelector('nav')).toBeNull();
    await act(async () => root.unmount());
  });

  // Like /zh-Hans/channels: the published languages are offered, but an
  // unpublished language in the address bar is not saved as a choice.
  it('does not persist Simplified Chinese from a profile URL', async () => {
    state.pathname = '/zh-Hans/channel/kaga-sumire';
    window.history.replaceState({}, '', state.pathname);
    document.cookie = 'ts-locale=en; Path=/';
    const root = createRoot(document.createElement('div'));
    await act(async () => root.render(<I18nProvider locale="zh-Hans"><EntryLanguageLinks /></I18nProvider>));
    expect(document.cookie).toContain('ts-locale=en');
    await act(async () => root.unmount());
  });
});

describe('streams language continuity', () => {
  it.each(['ja', 'zh-Hans'] as const)('syncs %s Live to persistent chrome without publishing new language links', async (locale) => {
    state.pathname = `/${locale}/streams/live`;
    window.history.replaceState({}, '', state.pathname);
    document.cookie = 'ts-locale=en; Path=/';
    window.eval(ThemeScript().props.dangerouslySetInnerHTML.__html);
    expect(document.documentElement.lang).toBe(locale);
    const host = document.createElement('div');
    const root = createRoot(host);
    await act(async () => root.render(<I18nProvider locale={locale}><EntryLanguageLinks /></I18nProvider>));
    expect(document.cookie).toContain(`ts-locale=${locale}`);
    expect(host.querySelector('nav')).toBeNull();
    await act(async () => root.unmount());
  });
});

describe('events entry language continuity', () => {
  it('persists a direct /ja/events locale and links zh-Hant, ja, and en events pages', async () => {
    state.pathname = '/ja/events';
    window.history.replaceState({}, '', '/ja/events');
    document.cookie = 'ts-locale=en; Path=/';
    const host = document.createElement('div');
    const root = createRoot(host);
    await act(async () => root.render(<I18nProvider locale="ja"><EntryLanguageLinks /></I18nProvider>));
    expect(document.documentElement.lang).toBe('ja');
    expect(document.cookie).toContain('ts-locale=ja');
    expect([...host.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual([
      '/zh-Hant/events', '/ja/events', '/en/events',
    ]);
    expect(host.querySelector('[aria-current="page"]')?.textContent).toBe('日本語');
    await act(async () => root.unmount());
  });

  it('does not persist Simplified Chinese from /zh-Hans/events', async () => {
    state.pathname = '/zh-Hans/events';
    window.history.replaceState({}, '', '/zh-Hans/events');
    document.cookie = 'ts-locale=en; Path=/';
    const host = document.createElement('div');
    const root = createRoot(host);
    await act(async () => root.render(<I18nProvider locale="zh-Hans"><EntryLanguageLinks /></I18nProvider>));
    expect(document.cookie).toContain('ts-locale=en');
    await act(async () => root.unmount());
  });
});
