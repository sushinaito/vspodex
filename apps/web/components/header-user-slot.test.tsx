// @vitest-environment jsdom
import { act, Component, type ComponentProps, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/components/i18n-provider';

const viewer = vi.hoisted(() => ({
  current: { supabaseUserId: null as string | null, profile: null as null | { displayName: string; avatarUrl: string | null; isAdmin: boolean }, profileReady: true },
}));
vi.mock('@/components/auth/viewer-provider', () => ({
  useViewer: () => viewer.current,
  ViewerProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/components/music-player-slot', () => ({ MusicPlayerSlot: () => null }));
vi.mock('@/components/music-playlist-provider', () => ({ MusicPlaylistProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/components/product-usage', () => ({ ProductUsage: () => null }));
vi.mock('@/components/use-cookie-locale', () => ({ useCookieLocale: () => 'en' }));
vi.mock('@/lib/header-back', () => ({ trackHeaderHistory: () => () => {} }));
const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn() }));
const pathname = vi.hoisted(() => ({ current: '/watch/youtube/video' }));
vi.mock('next/navigation', () => ({ usePathname: () => pathname.current, useRouter: () => router }));
type LinkProps = ComponentProps<'a'> & { prefetch?: boolean };
const links = vi.hoisted(() => ({
  Anchor: ({ children, prefetch, ...props }: LinkProps) => {
    // Next-only props must not be forwarded to the native anchor.
    void prefetch;
    return <a {...props}>{children}</a>;
  },
}));
vi.mock('next/link', () => ({ default: links.Anchor }));
vi.mock('@/components/hoverable-link', () => ({ HoverableLink: links.Anchor }));
// Keep the actual theme row so menu semantics and keyboard navigation cover it.
const themeActions = vi.hoisted(() => ({ update: vi.fn(), appearance: vi.fn() }));
vi.mock('@/lib/actions/profile', () => ({ updateThemeAction: themeActions.update, updateAppearanceAction: themeActions.appearance }));
const onboardingActions = vi.hoisted(() => ({ complete: vi.fn(), skip: vi.fn() }));
vi.mock('@/lib/actions/onboarding', () => ({ completeOnboardingAction: onboardingActions.complete, skipOnboardingAction: onboardingActions.skip }));
import { WelcomeFlow } from '@/app/(account)/welcome/_flow';
import { PersistentChrome } from './persistent-chrome';
import { SidebarAccountView } from './console/sidebar-account';
import { ThemeToggle } from './theme-toggle';
import { HeaderUserSlot } from './header-user-slot';
import { AppearanceSettings } from '@/app/(account)/settings/_appearance-settings';
import { DEFAULT_ACCENT } from '@/lib/brand';
import { accentOn } from '@/lib/accent-on';

describe('HeaderUserSlot', () => {
  let container: HTMLDivElement;
  let root: Root;
  let systemDark: boolean;
  let mediaListeners: Set<() => void>;
  async function changeSystem(dark: boolean) {
    systemDark = dark;
    await act(async () => mediaListeners.forEach((listener) => listener()));
  }
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    window.localStorage.clear();
    document.documentElement.dataset.theme = 'light';
    themeActions.update.mockReset().mockResolvedValue({ ok: true });
    themeActions.appearance.mockReset().mockImplementation(async (_prev, data: FormData) => ({
      ok: true, theme: data.get('themePreference'), accent: data.get('accentColor') || null,
    }));
    router.refresh.mockReset();
    router.push.mockReset();
    pathname.current = '/watch/youtube/video';
    onboardingActions.complete.mockReset();
    onboardingActions.skip.mockReset();
    document.documentElement.style.setProperty('--ts-accent', DEFAULT_ACCENT);
    document.documentElement.style.setProperty('--ts-accent-on', accentOn(DEFAULT_ACCENT));
    systemDark = false;
    mediaListeners = new Set();
    vi.stubGlobal('matchMedia', () => ({
      get matches() { return systemDark; },
      addEventListener: (type: string, listener: () => void) => { if (type === 'change') mediaListeners.add(listener); },
      removeEventListener: (type: string, listener: () => void) => { if (type === 'change') mediaListeners.delete(listener); },
    }));
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    expect(mediaListeners.size).toBe(0);
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  async function render(extra?: ReactNode) {
    await act(async () => root.render(
      <PersistentChrome><I18nProvider locale="en">
        <button type="button" data-testid="before-account">Before account</button>
        <HeaderUserSlot themeToggle={<button type="button" data-testid="theme-icon">Theme icon</button>} />
        <a href="#content" data-testid="after-account">Page content</a>
        {extra}
      </I18nProvider></PersistentChrome>,
    ));
  }

  it('keeps the theme toggle and login button inline for signed-out visitors', async () => {
    viewer.current = { supabaseUserId: null, profile: null, profileReady: true };
    await render();
    expect(container.querySelector('[data-testid="theme-icon"]')).not.toBeNull();
    // The login link returns the visitor to the page they were on.
    expect(container.querySelector('a[href="/login?next=%2Fwatch%2Fyoutube%2Fvideo"]')).not.toBeNull();
    expect(container.querySelector('[aria-haspopup="menu"]')).toBeNull();
  });

  it('folds theme, admin, settings and sign-out into one downward account menu', async () => {
    viewer.current = { supabaseUserId: 'user', profile: { displayName: 'Yoru', avatarUrl: null, isAdmin: true }, profileReady: true };
    await render();
    expect(container.querySelector('[data-testid="theme-icon"]')).toBeNull();
    expect(container.querySelector('form[action="/auth/sign-out"]')).toBeNull();
    const button = container.querySelector<HTMLButtonElement>('button.ts-cs-account--header')!;
    await act(async () => button.click());
    const menu = document.body.querySelector<HTMLElement>('.ts-cs-account-menu--header')!;
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(menu.style.top).not.toBe('');
    expect(menu.style.bottom).toBe('');
    expect(menu.querySelector('a[href="/admin"]')).not.toBeNull();
    expect(menu.querySelector('a[href="/settings"]')).not.toBeNull();
    expect(menu.querySelector('.ts-theme-toggle--row')).not.toBeNull();
    expect(menu.querySelector('form[action="/auth/sign-out"]')).not.toBeNull();
  });

  it('gives a signed-in visitor whose profile read degraded an account menu, not a login button', async () => {
    viewer.current = { supabaseUserId: 'user', profile: null, profileReady: true };
    await render();
    expect(container.querySelector('a[href^="/login"]')).toBeNull();
    expect(container.querySelector('button.ts-cs-account--header')).not.toBeNull();
  });

  async function key(target: Element, value: string, shiftKey = false) {
    await act(async () => target.dispatchEvent(new KeyboardEvent('keydown', { key: value, shiftKey, bubbles: true, cancelable: true })));
  }
  async function openFromKeyboard(isAdmin: boolean, value = 'Enter', degraded = false) {
    viewer.current = { supabaseUserId: 'user', profile: degraded ? null : { displayName: 'Yoru', avatarUrl: null, isAdmin }, profileReady: true };
    await render();
    const trigger = container.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!;
    trigger.focus();
    await key(trigger, value);
    // JSDOM has no native key activation; keyboard-generated click has detail 0.
    if (value === 'Enter' || value === ' ') await act(async () => trigger.click());
    return trigger;
  }
  function menuItems() {
    return [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')];
  }

  it.each(['Enter', ' '] as const)('moves focus into the header account menu on %s and restores it on Escape', async (value) => {
    const trigger = await openFromKeyboard(false, value);
    const items = menuItems();
    expect(items).toHaveLength(4);
    expect(items[0]!.getAttribute('href')).toBe('/settings');
    expect(items[2]!.classList.contains('ts-theme-toggle--row')).toBe(true);
    expect(document.activeElement).toBe(items[0]);
    await key(items[0]!, 'Escape');
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('navigates every admin menu item including theme, wraps, and handles Home/End', async () => {
    await openFromKeyboard(true);
    const items = menuItems();
    expect(document.activeElement).toBe(items[0]);
    expect(items[0]!.textContent).toBe('Admin');
    for (let index = 1; index < items.length; index++) {
      await key(document.activeElement!, 'ArrowDown');
      expect(document.activeElement).toBe(items[index]);
    }
    expect(document.activeElement?.closest('form')?.getAttribute('action')).toBe('/auth/sign-out');
    await key(document.activeElement!, 'ArrowDown');
    expect(document.activeElement).toBe(items[0]);
    await key(document.activeElement!, 'ArrowUp');
    expect(document.activeElement).toBe(items.at(-1));
    await key(document.activeElement!, 'Home');
    expect(document.activeElement).toBe(items[0]);
    await key(document.activeElement!, 'End');
    expect(document.activeElement).toBe(items.at(-1));
  });

  it.each([false, true])('exits the portalled menu at the trigger for Tab (shift=%s)', async (shiftKey) => {
    const trigger = await openFromKeyboard(false);
    const event = new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true });
    await act(async () => document.activeElement!.dispatchEvent(event));
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    // The browser performs its normal adjacent Tab move after this handler.
    expect(event.defaultPrevented).toBe(false);
  });

  it.each(['ArrowDown', 'ArrowUp'] as const)('opens the degraded signed-in menu with %s', async (value) => {
    await openFromKeyboard(false, value, true);
    const items = menuItems();
    expect(items).toHaveLength(4);
    expect(document.activeElement).toBe(value === 'ArrowDown' ? items[0] : items.at(-1));
    expect(container.querySelector('a[href^="/login"]')).toBeNull();
  });

  it('dismisses when focus leaves the menu without stealing outside focus', async () => {
    await openFromKeyboard(false);
    const outside = container.querySelector<HTMLAnchorElement>('[data-testid="after-account"]')!;
    await act(async () => outside.focus());
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(outside);
  });

  it('follows System before profile resolution and while the header menu is closed', async () => {
    window.localStorage.setItem('ts-theme-mode', 'system');
    viewer.current = { supabaseUserId: 'user', profile: null, profileReady: false };
    await render();
    expect(themeActions.update).not.toHaveBeenCalled();
    await changeSystem(true);
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(themeActions.update.mock.calls).toEqual([['dark']]);
    await openFromKeyboard(false);
    await key(document.activeElement!, 'Escape');
    await changeSystem(false);
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(themeActions.update.mock.calls).toEqual([['dark'], ['light']]);
    expect(mediaListeners.size).toBe(1);
  });

  it('does not persist unchanged System theme when header/sidebar menus repeatedly remount', async () => {
    window.localStorage.setItem('ts-theme-mode', 'system');
    viewer.current = { supabaseUserId: 'user', profile: { displayName: 'Yoru', avatarUrl: null, isAdmin: false }, profileReady: true };
    await render(<SidebarAccountView user={{ displayName: 'Sidebar', avatarUrl: null, isAdmin: false }} />);
    for (let repeat = 0; repeat < 3; repeat++) {
      for (const variant of ['header', 'rail']) {
        const trigger = container.querySelector<HTMLButtonElement>(`.ts-cs-account--${variant}`)!;
        await act(async () => trigger.click());
        await key(document.activeElement!, 'Escape');
      }
    }
    expect(themeActions.update).not.toHaveBeenCalled();
    expect(mediaListeners.size).toBe(1);
    await changeSystem(true);
    await changeSystem(true); // Duplicate event: same effective theme, no write.
    expect(themeActions.update.mock.calls).toEqual([['dark']]);
    // Simulate a route child being replaced under persistent chrome.
    await render(<p>Next route</p>);
    expect(themeActions.update).toHaveBeenCalledTimes(1);
    expect(mediaListeners.size).toBe(1);
  });

  it('shares the selected mode across controls without persisting an unchanged resolution', async () => {
    window.localStorage.setItem('ts-theme-mode', 'dark');
    document.documentElement.dataset.theme = 'dark';
    systemDark = true;
    viewer.current = { supabaseUserId: 'user', profile: { displayName: 'Yoru', avatarUrl: null, isAdmin: false }, profileReady: true };
    await render(<ThemeToggle />);
    const trigger = container.querySelector<HTMLButtonElement>('.ts-cs-account--header')!;
    await act(async () => trigger.click());
    const row = document.querySelector<HTMLButtonElement>('.ts-theme-toggle--row')!;
    await act(async () => row.click()); // dark → system resolves to the same dark.
    expect(window.localStorage.getItem('ts-theme-mode')).toBe('system');
    expect(themeActions.update).not.toHaveBeenCalled();
    const icon = container.querySelector<HTMLButtonElement>('.ts-theme-toggle')!;
    expect(icon.dataset.mode).toBe('system');
    await changeSystem(false);
    expect(themeActions.update.mock.calls).toEqual([['light']]);
    await act(async () => icon.click()); // system → explicit light, unchanged resolution.
    expect(icon.dataset.mode).toBe('light');
    expect(themeActions.update).toHaveBeenCalledTimes(1);
    expect(mediaListeners.size).toBe(0);
    await changeSystem(true);
    expect(document.documentElement.dataset.theme).toBe('light');
    await act(async () => trigger.click());
    expect(document.querySelector<HTMLElement>('.ts-theme-toggle--row')!.dataset.mode).toBe('light');
  });

  it('retains the same-tab System choice if storage writes and later reads fail', async () => {
    document.documentElement.dataset.theme = 'dark';
    systemDark = true;
    const trigger = await openFromKeyboard(false);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('storage disabled'); });
    await act(async () => document.querySelector<HTMLButtonElement>('.ts-theme-toggle--row')!.click());
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('storage disabled'); });
    await act(async () => trigger.click());
    expect(document.querySelector<HTMLElement>('.ts-theme-toggle--row')!.dataset.mode).toBe('system');
    await key(document.activeElement!, 'Escape');
    await changeSystem(false);
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(themeActions.update.mock.calls).toEqual([['light']]);
  });

  it("accepts another tab's mode without echoing its persistence action", async () => {
    window.localStorage.setItem('ts-theme-mode', 'system');
    await openFromKeyboard(false);
    await key(document.activeElement!, 'Escape');
    window.localStorage.setItem('ts-theme-mode', 'dark');
    await act(async () => window.dispatchEvent(new StorageEvent('storage', {
      key: 'ts-theme-mode', newValue: 'dark', storageArea: window.localStorage,
    })));
    expect(document.documentElement.dataset.theme).toBe('dark');
    await openFromKeyboard(false);
    expect(document.querySelector<HTMLElement>('.ts-theme-toggle--row')!.dataset.mode).toBe('dark');
    expect(themeActions.update).not.toHaveBeenCalled();
    expect(mediaListeners.size).toBe(0);
  });

  async function renderAppearance() {
    await render(<AppearanceSettings initial={{
      themePreference: 'dark', accentColor: null, oshiAccentColor: null, oshiName: null,
    }} />);
  }
  async function chooseAppearance(theme: 'dark' | 'light', accent?: string) {
    const form = container.querySelector<HTMLFormElement>('.ts-settings-form')!;
    const option = form.querySelector<HTMLButtonElement>(
      theme === 'dark' ? '.ts-settings-segmented__option:first-child' : '.ts-settings-segmented__option:last-child',
    )!;
    await act(async () => option.click());
    if (accent) await act(async () => form.querySelector<HTMLButtonElement>('[aria-label="' + accent + '"]')!.click());
  }
  async function saveAppearance() {
    await act(async () => container.querySelector<HTMLFormElement>('.ts-settings-form')!.requestSubmit());
  }
  async function openCurrentAccount() {
    const trigger = container.querySelector<HTMLButtonElement>('.ts-cs-account--header')!;
    await act(async () => trigger.click());
    return document.querySelector<HTMLButtonElement>('.ts-theme-toggle--row')!;
  }
  async function startDarkAppearance(system = false) {
    document.documentElement.dataset.theme = 'dark';
    systemDark = true;
    if (system) window.localStorage.setItem('ts-theme-mode', 'system');
    viewer.current = { supabaseUserId: 'user', profile: { displayName: 'Yoru', avatarUrl: null, isAdmin: false }, profileReady: true };
    await render();
    await renderAppearance();
  }

  it.each([false, true])('adopts a saved Appearance theme across navigation without a duplicate action (storage unavailable=%s)', async (storageUnavailable) => {
    await startDarkAppearance();
    if (storageUnavailable) {
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('storage disabled'); });
    }
    await chooseAppearance('light');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(window.localStorage.getItem('ts-theme-mode')).toBeNull();
    expect(themeActions.update).not.toHaveBeenCalled();
    await saveAppearance();
    expect(themeActions.appearance).toHaveBeenCalledTimes(1);
    expect(router.refresh).toHaveBeenCalledTimes(1);
    expect(themeActions.update).not.toHaveBeenCalled();
    await render(<p>Watch route</p>); // PersistentChrome and its provider survive.
    expect(document.documentElement.dataset.theme).toBe('light');
    const row = await openCurrentAccount();
    expect(row.dataset.mode).toBe('light');
    if (!storageUnavailable) expect(window.localStorage.getItem('ts-theme-mode')).toBe('light');
    await act(async () => row.click()); // Saved Light → Dark is a real change.
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(themeActions.update.mock.calls).toEqual([['dark']]);
  });

  it('restores a canceled Appearance preview without changing the saved preference', async () => {
    await startDarkAppearance();
    await chooseAppearance('light', 'Cyan');
    expect(document.documentElement.dataset.theme).toBe('light');
    await render(<p>Watch route</p>);
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(document.documentElement.style.getPropertyValue('--ts-accent')).toBe(DEFAULT_ACCENT);
    expect((await openCurrentAccount()).dataset.mode).toBe('dark');
    expect(window.localStorage.getItem('ts-theme-mode')).toBeNull();
    expect(themeActions.appearance).not.toHaveBeenCalled();
    expect(themeActions.update).not.toHaveBeenCalled();
  });

  it('keeps System changes behind an Appearance preview and restores their latest resolution on cancel', async () => {
    await startDarkAppearance(true);
    await chooseAppearance('light');
    await changeSystem(false);
    await changeSystem(true);
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(themeActions.update.mock.calls).toEqual([['light'], ['dark']]);
    await render(<p>Watch route</p>);
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect((await openCurrentAccount()).dataset.mode).toBe('system');
    expect(mediaListeners.size).toBe(1);
    expect(themeActions.update).toHaveBeenCalledTimes(2);
  });

  it('restores the last saved Appearance values after a subsequent unsaved preview', async () => {
    await startDarkAppearance();
    await chooseAppearance('light', 'Cyan');
    await saveAppearance();
    await chooseAppearance('dark', 'Violet');
    await render(<p>Watch route</p>);
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(document.documentElement.style.getPropertyValue('--ts-accent')).toBe('#06b6d4');
    expect(document.documentElement.style.getPropertyValue('--ts-accent-on')).toBe(accentOn('#06b6d4'));
    expect((await openCurrentAccount()).dataset.mode).toBe('light');
    expect(themeActions.appearance).toHaveBeenCalledTimes(1);
    expect(themeActions.update).not.toHaveBeenCalled();
  });

  it('does not adopt a failed Appearance save or let its preview change the action baseline', async () => {
    themeActions.appearance.mockResolvedValue({ ok: false, errorKey: 'profile.error.invalidInput' });
    await startDarkAppearance(true);
    await chooseAppearance('light');
    await saveAppearance();
    expect(container.querySelector('[role="status"]')?.classList.contains('is-error')).toBe(true);
    expect(router.refresh).not.toHaveBeenCalled();
    await render(<p>Watch route</p>);
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect((await openCurrentAccount()).dataset.mode).toBe('system');
    expect(themeActions.update).not.toHaveBeenCalled();
    await key(document.activeElement!, 'Escape');
    await changeSystem(false);
    expect(themeActions.update.mock.calls).toEqual([['light']]);
  });

  it('adopts the returned saved values while preserving a newer in-flight Appearance preview', async () => {
    let finish!: (value: { ok: true; theme: 'light'; accent: string }) => void;
    themeActions.appearance.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    await startDarkAppearance();
    await chooseAppearance('light', 'Cyan');
    await saveAppearance();
    expect(container.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
    await chooseAppearance('dark', 'Violet');
    await act(async () => finish({ ok: true, theme: 'light', accent: '#06b6d4' }));
    expect(document.documentElement.dataset.theme).toBe('dark'); // Newer unsaved preview.
    expect(themeActions.update).not.toHaveBeenCalled();
    await render(<p>Watch route</p>);
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(document.documentElement.style.getPropertyValue('--ts-accent')).toBe('#06b6d4');
    const row = await openCurrentAccount();
    expect(row.dataset.mode).toBe('light');
    await act(async () => row.click());
    expect(themeActions.update.mock.calls).toEqual([['dark']]);
    expect(themeActions.appearance).toHaveBeenCalledTimes(1);
  });


  // Next queues ordinary server actions behind an in-flight Appearance action.
  // Check the final persisted value as well as the provider's visible state.
  function holdSerializedAppearance(outcome: 'success' | 'failure' | 'throw' = 'success', initialAccent: string | null = null) {
    let persisted: 'dark' | 'light' = 'dark';
    let persistedAccent = initialAccent;
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    let queue = Promise.resolve();
    function enqueue<T>(mutation: () => Promise<T>): Promise<T> {
      const result = queue.then(mutation);
      queue = result.then(() => {}, () => {});
      return result;
    }
    themeActions.appearance.mockImplementation((_prev, data: FormData) => enqueue(async () => {
      await pending;
      if (outcome === 'throw') throw new Error('Appearance unavailable');
      if (outcome === 'failure') return { ok: false, errorKey: 'profile.error.invalidInput' };
      persisted = data.get('themePreference') as 'dark' | 'light';
      persistedAccent = data.get('accentColor') as string || null;
      return { ok: true, theme: persisted, accent: persistedAccent };
    }));
    themeActions.update.mockImplementation((theme: 'dark' | 'light') => enqueue(async () => {
      persisted = theme;
      return { ok: true, theme };
    }));
    return {
      get persisted() { return persisted; },
      get accent() { return persistedAccent; },
      async complete() {
        await act(async () => { finish(); await queue; });
        // Settlement can enqueue one coalesced Theme action.
        await act(async () => { await queue; });
      },
    };
  }

  it('does not queue a System write behind a successful Appearance save', async () => {
    const server = holdSerializedAppearance();
    await startDarkAppearance(true);
    await chooseAppearance('dark', 'Cyan');
    await saveAppearance();
    await changeSystem(false);
    const pendingCalls = themeActions.update.mock.calls.length;
    await server.complete();
    await render(<p>Watch route</p>);
    expect(server.persisted).toBe('dark');
    expect(document.documentElement.dataset.theme).toBe('dark');
    const row = await openCurrentAccount();
    expect(row.dataset.mode).toBe('dark');
    expect(window.localStorage.getItem('ts-theme-mode')).toBe('dark');
    expect(pendingCalls).toBe(0);
    expect(themeActions.update).not.toHaveBeenCalled();
    expect(mediaListeners.size).toBe(0);
    await act(async () => row.click()); // Dark → System, now resolving Light.
    expect(server.persisted).toBe('light');
    expect(themeActions.update.mock.calls).toEqual([['light']]);
  });

  it.each([false, true])('coalesces System changes after a failed pending save (ends dark=%s)', async (endsDark) => {
    const server = holdSerializedAppearance('failure');
    await startDarkAppearance(true);
    await saveAppearance();
    await changeSystem(false);
    await changeSystem(true);
    if (!endsDark) await changeSystem(false);
    const pendingCalls = themeActions.update.mock.calls.length;
    await server.complete();
    await render(<p>Watch route</p>);
    expect(pendingCalls).toBe(0);
    expect(server.persisted).toBe(endsDark ? 'dark' : 'light');
    expect(document.documentElement.dataset.theme).toBe(server.persisted);
    expect((await openCurrentAccount()).dataset.mode).toBe('system');
    expect(themeActions.update.mock.calls).toEqual(endsDark ? [] : [['light']]);
    expect(router.refresh).not.toHaveBeenCalled();
    expect(mediaListeners.size).toBe(1);
    await key(document.activeElement!, 'Escape');
    await changeSystem(!endsDark);
    expect(server.persisted).toBe(endsDark ? 'light' : 'dark');
    expect(themeActions.update).toHaveBeenCalledTimes(endsDark ? 1 : 2);
  });

  it('preserves a newer explicit choice and reconciles it once after the older Appearance save', async () => {
    const server = holdSerializedAppearance();
    await startDarkAppearance(true);
    await chooseAppearance('dark', 'Cyan');
    await saveAppearance();
    await changeSystem(false);
    const row = await openCurrentAccount();
    await act(async () => row.click()); // System → explicit Light after submission.
    const pendingCalls = themeActions.update.mock.calls.length;
    await key(document.activeElement!, 'Escape');
    await server.complete();
    await render(<p>Watch route</p>);
    expect((await openCurrentAccount()).dataset.mode).toBe('light');
    expect(server.persisted).toBe('light');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(window.localStorage.getItem('ts-theme-mode')).toBe('light');
    expect(document.documentElement.style.getPropertyValue('--ts-accent')).toBe('#06b6d4');
    expect(pendingCalls).toBe(0);
    expect(themeActions.update.mock.calls).toEqual([['light']]);
    expect(mediaListeners.size).toBe(0);
  });

  it('releases a pending save after navigating away and restores the latest System resolution', async () => {
    const server = holdSerializedAppearance('failure');
    await startDarkAppearance(true);
    await saveAppearance();
    await changeSystem(false);
    const pendingCalls = themeActions.update.mock.calls.length;
    await render(<p>Watch route</p>);
    expect(document.documentElement.dataset.theme).toBe('light');
    await server.complete();
    expect(pendingCalls).toBe(0);
    expect(server.persisted).toBe('light');
    expect(themeActions.update.mock.calls).toEqual([['light']]);
    await changeSystem(true);
    expect(server.persisted).toBe('dark');
    expect(themeActions.update.mock.calls).toEqual([['light'], ['dark']]);
  });

  it('releases theme deferral when an Appearance action throws', async () => {
    class AppearanceBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
      state = { failed: false };
      static getDerivedStateFromError() { return { failed: true }; }
      componentDidCatch() {}
      render() { return this.state.failed ? <p>Appearance failed</p> : this.props.children; }
    }
    const server = holdSerializedAppearance('throw');
    await startDarkAppearance(true);
    await render(<AppearanceBoundary><AppearanceSettings initial={{
      themePreference: 'dark', accentColor: null, oshiAccentColor: null, oshiName: null,
    }} /></AppearanceBoundary>);
    await saveAppearance();
    await changeSystem(false);
    const pendingCalls = themeActions.update.mock.calls.length;
    // React reports the deliberate thrown action even though the boundary handles it.
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    await server.complete();
    errorLog.mockRestore();
    expect(container.textContent).toContain('Appearance failed');
    expect(pendingCalls).toBe(0);
    expect(server.persisted).toBe('light');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(themeActions.update.mock.calls).toEqual([['light']]);
    await changeSystem(true);
    expect(server.persisted).toBe('dark');
    expect(themeActions.update.mock.calls).toEqual([['light'], ['dark']]);
  });

  it.each(['remove', 'clear'] as const)('never adopts an unsaved preview on a cross-tab storage %s', async (operation) => {
    await startDarkAppearance();
    window.localStorage.setItem('ts-theme-mode', 'dark');
    await chooseAppearance('light', 'Cyan');
    if (operation === 'clear') window.localStorage.clear();
    else window.localStorage.removeItem('ts-theme-mode');
    await act(async () => window.dispatchEvent(new StorageEvent('storage', {
      key: operation === 'clear' ? null : 'ts-theme-mode', newValue: null, storageArea: window.localStorage,
    })));
    expect(document.documentElement.dataset.theme).toBe('light'); // Still only a preview.
    await render(<p>Watch route</p>);
    expect(document.documentElement.dataset.theme).toBe('dark');
    const row = await openCurrentAccount();
    expect(row.dataset.mode).toBe('dark');
    expect(document.documentElement.style.getPropertyValue('--ts-accent')).toBe(DEFAULT_ACCENT);
    expect(themeActions.appearance).not.toHaveBeenCalled();
    expect(themeActions.update).not.toHaveBeenCalled();
    await act(async () => row.click()); // Dark → System, still Dark.
    expect(themeActions.update).not.toHaveBeenCalled();
    await changeSystem(false);
    expect(themeActions.update.mock.calls).toEqual([['light']]);
  });


  function expectAccent(accent: string | null) {
    expect(document.documentElement.style.getPropertyValue('--ts-accent')).toBe(accent ?? '');
    expect(document.documentElement.style.getPropertyValue('--ts-accent-on')).toBe(accent ? accentOn(accent) : '');
  }

  it.each([
    { label: 'Violet', saved: '#8b5cf6', displayed: '#8b5cf6' },
    { label: 'VspoDex', saved: null, displayed: DEFAULT_ACCENT },
  ])('applies a successful second $label accent save after the form has unmounted', async ({ label, saved, displayed }) => {
    await startDarkAppearance();
    await chooseAppearance('dark', 'Cyan');
    await saveAppearance();
    expectAccent('#06b6d4');
    const server = holdSerializedAppearance('success', '#06b6d4');
    await chooseAppearance('dark', label);
    await saveAppearance();
    await render(<p>Home route</p>);
    expectAccent('#06b6d4'); // The second save has not succeeded yet.
    await server.complete();
    expect(server.accent).toBe(saved);
    expectAccent(displayed);
    expect(themeActions.appearance).toHaveBeenCalledTimes(2);
    expect(themeActions.update).not.toHaveBeenCalled();
    expect(router.refresh).toHaveBeenCalledTimes(2);
  });

  it('keeps a newer form preview visible while adopting a departed form successful accent save', async () => {
    await startDarkAppearance();
    await chooseAppearance('dark', 'Cyan');
    await saveAppearance();
    const server = holdSerializedAppearance('success', '#06b6d4');
    await chooseAppearance('dark', 'Violet');
    await saveAppearance();
    await render(<p>Home route</p>);
    await renderAppearance();
    await chooseAppearance('dark', 'Emerald');
    await server.complete();
    expect(server.accent).toBe('#8b5cf6');
    expectAccent('#22c55e'); // New unsaved preview owns the document.
    await render(<p>Home route</p>);
    expectAccent('#8b5cf6'); // Cancel restores the newly saved baseline.
    expect(themeActions.appearance).toHaveBeenCalledTimes(2);
    expect(themeActions.update).not.toHaveBeenCalled();
  });

  it('retains the previous saved accent when a second save fails after navigation', async () => {
    await startDarkAppearance();
    await chooseAppearance('dark', 'Cyan');
    await saveAppearance();
    const server = holdSerializedAppearance('failure', '#06b6d4');
    await chooseAppearance('dark', 'Violet');
    await saveAppearance();
    await render(<p>Home route</p>);
    await server.complete();
    expect(server.accent).toBe('#06b6d4');
    expectAccent('#06b6d4');
    expect(themeActions.appearance).toHaveBeenCalledTimes(2);
    expect(themeActions.update).not.toHaveBeenCalled();
    expect(router.refresh).toHaveBeenCalledTimes(1);
  });

  it.each(['#8b5cf6', null])('shares a late Welcome accent save (%s) with the current preview owner', async (savedAccent) => {
    let finish!: (value: { ok: true; data: { accentColor: string | null } }) => void;
    onboardingActions.complete.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    await startDarkAppearance();
    await render(<WelcomeFlow channels={[]} nextUrl="/" initial={{ oshiChannelId: null, displayName: 'Yoru' }} />);
    await act(async () => container.querySelector<HTMLButtonElement>('.ts-welcome .ts-button-primary')!.click());
    await renderAppearance();
    await chooseAppearance('dark', 'Emerald');
    await act(async () => finish({ ok: true, data: { accentColor: savedAccent } }));
    expectAccent('#22c55e');
    await render(<p>Home route</p>);
    expectAccent(savedAccent);
    expect(onboardingActions.complete).toHaveBeenCalledTimes(1);
    expect(router.push).toHaveBeenCalledTimes(1);
    expect(router.refresh).toHaveBeenCalledTimes(1);
    expect(themeActions.appearance).not.toHaveBeenCalled();
    expect(themeActions.update).not.toHaveBeenCalled();
  });

  it('holds the reserved placeholder until the viewer resolves', async () => {
    viewer.current = { supabaseUserId: null, profile: null, profileReady: false };
    await render();
    expect(container.querySelector('.ts-header-userslot-placeholder')).not.toBeNull();
    expect(container.querySelector('a[href^="/login"]')).toBeNull();
  });

  it('hides the redundant Log in button when already on /login while keeping the theme toggle', async () => {
    pathname.current = '/login';
    viewer.current = { supabaseUserId: null, profile: null, profileReady: true };
    await render();
    expect(container.querySelector('[data-testid="theme-icon"]')).not.toBeNull();
    expect(container.querySelector('a[href^="/login"]')).toBeNull();
  });
});
