// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/components/i18n-provider';

/**
 * Failure modes and expected outcomes for the foot-row language control:
 * 1. It is missing from the rail or the mobile menu, or sits outside the
 *    Feedback + Updates row. Expected: both foot rows hold Feedback, Updates
 *    and the language control, in that order.
 * 2. The menu is unreachable or traps focus. Expected: a globe button opens
 *    a menu of four radio items with the current one checked and focused;
 *    arrows move, Escape closes and returns focus. The sidebar is never
 *    mounted on /watch, so this menu can never cover a Twitch player.
 * 3. A choice is lost or misrouted. Expected: the ts-locale cookie, <html lang>
 *    and the locale event change at once; an unprefixed URL refreshes, a
 *    /<locale>/ URL is pushed to the same path in the new language.
 * 4. Signed-out choices call the server, or signed-in ones skip the account.
 *    Expected: only a signed-in change saves the account language.
 * 5. The control renders differently on the server and leaks session state
 *    into the shared CDN HTML. Expected: the markup depends only on locale.
 */

const nav = vi.hoisted(() => ({
  push: vi.fn(),
  refresh: vi.fn(),
  userId: null as string | null,
}));
vi.mock('next/navigation', () => ({
  usePathname: () => '/',
  useRouter: () => ({ push: nav.push, refresh: nav.refresh, prefetch: () => {} }),
}));
vi.mock('@/components/auth/viewer-provider', () => ({
  useViewer: () => ({ ready: true, supabaseUserId: nav.userId, profile: null, profileReady: true }),
}));
const saveLanguage = vi.hoisted(() => vi.fn(async () => ({ ok: true })));
vi.mock('@/lib/actions/profile', () => ({ saveAccountLanguageAction: saveLanguage }));

import { SidebarLocale } from './sidebar-locale';
import { ConsoleSidebar } from './sidebar';
import { ConsoleMobileNav } from './mobile-nav';

const css = readFileSync(join(__dirname, '../../app/globals.css'), 'utf8');

describe('foot-row placement', () => {
  function footOrder(html: string, rowClass: string) {
    const start = html.indexOf(rowClass);
    expect(start).toBeGreaterThan(-1);
    const row = html.slice(start, html.indexOf('ts-cs-account', start));
    return [row.indexOf('ts-cs-feedback'), row.indexOf('ts-cs-updates'), row.indexOf('ts-cs-lang')] as const;
  }

  it('puts the language control after Feedback and Updates in the rail', () => {
    const html = renderToStaticMarkup(
      <I18nProvider locale="ja">
        <ConsoleSidebar />
      </I18nProvider>,
    );
    const [feedback, updates, lang] = footOrder(html, 'class="ts-cs-foot-actions"');
    expect(feedback).toBeGreaterThan(-1);
    expect(updates).toBeGreaterThan(feedback);
    expect(lang).toBeGreaterThan(updates);
  });

  it('puts the language control after Feedback and Updates in the mobile menu', () => {
    const html = renderToStaticMarkup(
      <I18nProvider locale="ja">
        <ConsoleMobileNav />
      </I18nProvider>,
    );
    const [feedback, updates, lang] = footOrder(html, 'ts-cs-foot-actions ts-cs-foot-actions--sheet');
    expect(feedback).toBeGreaterThan(-1);
    expect(updates).toBeGreaterThan(feedback);
    expect(lang).toBeGreaterThan(updates);
    expect(html).toContain('ts-cs-lang--sheet');
  });

  it('keeps the language control as narrow as the Updates icon', () => {
    const rule = (selector: string) => {
      const at = css.indexOf(`${selector} {`);
      expect(at).toBeGreaterThan(-1);
      return css.slice(at, css.indexOf('}', at));
    };
    expect(rule('.ts-cs-foot-actions > .ts-cs-feedback')).toContain('flex: 1 1 auto;');
    expect(rule('.ts-cs-updates')).toContain('flex: 0 0 2.25rem;');
    expect(rule('.ts-cs-lang')).toContain('flex: 0 0 2.25rem;');
    // The row is 195px wide: with two 36px squares, ja「フィードバック」(87px)
    // only fits once the row's Feedback drops its icon.
    expect(rule('.ts-cs-foot-actions > .ts-cs-feedback > svg')).toContain('display: none;');
  });

  it('renders the same markup for every viewer (shared CDN HTML stays session-free)', () => {
    const signedOut = renderToStaticMarkup(
      <I18nProvider locale="en">
        <SidebarLocale />
      </I18nProvider>,
    );
    nav.userId = 'user-1';
    try {
      const signedIn = renderToStaticMarkup(
        <I18nProvider locale="en">
          <SidebarLocale />
        </I18nProvider>,
      );
      expect(signedIn).toBe(signedOut);
    } finally {
      nav.userId = null;
    }
  });
});

describe('SidebarLocale', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    document.cookie = 'ts-locale=; Max-Age=0; Path=/';
    window.history.replaceState(null, '', '/');
    nav.push.mockReset();
    nav.refresh.mockReset();
    nav.userId = null;
    saveLanguage.mockClear();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    host.remove();
    window.history.replaceState(null, '', '/');
    vi.unstubAllGlobals();
  });

  async function mount(locale: 'zh-Hant' | 'ja' | 'en' | 'zh-Hans' = 'zh-Hant') {
    await act(async () => {
      root.render(
        <I18nProvider locale={locale}>
          <SidebarLocale />
        </I18nProvider>,
      );
    });
    return host.querySelector<HTMLButtonElement>('button.ts-cs-lang')!;
  }

  const menu = () => document.querySelector<HTMLElement>('[role="menu"]');
  const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];

  async function openMenu(trigger: HTMLButtonElement) {
    await act(async () => { trigger.click(); });
    return items();
  }

  async function choose(trigger: HTMLButtonElement, value: string) {
    const list = await openMenu(trigger);
    const item = list.find((el) => el.getAttribute('lang') === value)!;
    await act(async () => { item.click(); });
  }

  it('is a globe icon button that opens a menu of all four languages', async () => {
    const trigger = await mount('zh-Hans');
    expect(trigger.querySelector('svg')).not.toBeNull();
    expect(trigger.textContent).toBe('');
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.getAttribute('aria-label')).toBe('语言');
    expect(trigger.title).toBe('语言: 简体中文');
    expect(host.querySelector('select')).toBeNull();
    expect(menu()).toBeNull();

    const list = await openMenu(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(menu()?.getAttribute('aria-label')).toBe('语言');
    // Portalled to <body>, like the account menu, so the BGM player cannot cover it.
    expect(host.contains(menu())).toBe(false);
    expect(list.map((el) => [el.getAttribute('lang'), el.textContent])).toEqual([
      ['zh-Hant', '繁體中文'],
      ['zh-Hans', '简体中文'],
      ['en', 'English'],
      ['ja', '日本語'],
    ]);
    expect(list.map((el) => el.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false', 'false']);
    expect(document.activeElement).toBe(list[1]);
    expect(document.querySelector('a[role="menuitemradio"]')).toBeNull();
  });

  it('moves with the arrow keys and closes on Escape with focus back on the globe', async () => {
    const trigger = await mount('zh-Hant');
    const list = await openMenu(trigger);
    expect(document.activeElement).toBe(list[0]);
    await act(async () => {
      menu()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(document.activeElement).toBe(list[1]);
    await act(async () => {
      menu()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
      menu()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    });
    expect(document.activeElement).toBe(list[3]);
    await act(async () => {
      menu()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(nav.refresh).not.toHaveBeenCalled();
  });

  it('on an unprefixed URL writes the cookie and lang, then refreshes once', async () => {
    const onChange = vi.fn();
    window.addEventListener('ts-locale-change', onChange);
    try {
      const trigger = await mount('zh-Hant');
      await choose(trigger, 'ja');
      expect(document.cookie).toContain('ts-locale=ja');
      expect(document.documentElement.lang).toBe('ja');
      expect(onChange).toHaveBeenCalledOnce();
      expect(nav.refresh).toHaveBeenCalledOnce();
      expect(nav.push).not.toHaveBeenCalled();
      expect(menu()).toBeNull();
      expect(document.activeElement).toBe(trigger);
      // The globe names the choice before the refreshed page arrives.
      expect(trigger.title).toBe('語言: 日本語');
      // Signed out: the cookie is the whole preference; no server call.
      expect(saveLanguage).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('ts-locale-change', onChange);
    }
  });

  it('choosing the current language only closes the menu', async () => {
    const trigger = await mount('en');
    await choose(trigger, 'en');
    expect(menu()).toBeNull();
    expect(nav.refresh).not.toHaveBeenCalled();
    expect(nav.push).not.toHaveBeenCalled();
    expect(document.cookie).not.toContain('ts-locale=');
  });

  it('on a /<locale>/ URL pushes the same path, query and hash in the new language', async () => {
    window.history.replaceState(null, '', '/en/streams/upcoming?tab=x#top');
    const trigger = await mount('en');
    await choose(trigger, 'ja');
    expect(nav.push).toHaveBeenCalledWith('/ja/streams/upcoming?tab=x#top');
    expect(nav.refresh).not.toHaveBeenCalled();
    expect(document.cookie).toContain('ts-locale=ja');
  });

  it('saves the account language when signed in, only on a change', async () => {
    nav.userId = 'user-1';
    const trigger = await mount('zh-Hant');
    await openMenu(trigger);
    expect(saveLanguage).not.toHaveBeenCalled();
    await act(async () => { items().find((el) => el.getAttribute('lang') === 'en')!.click(); });
    expect(saveLanguage).toHaveBeenCalledOnce();
    expect(saveLanguage).toHaveBeenCalledWith('en');
  });
});
