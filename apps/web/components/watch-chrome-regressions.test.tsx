// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/components/i18n-provider';
import { HeaderActions } from '@/components/header-actions';
import { HomeIntroStrip, HOME_INTRO_DISMISSED_KEY } from '@/components/home-intro-strip';
import { ClipCard } from '@/components/clips/clip-card';
import { CommandPalette } from '@/components/command-palette';
import { Player } from '@/app/[locale]/watch/[platform]/[videoId]/_player';
import type { ClipCardRow } from '@/lib/clips/queries';
import type { YouTubeIframePlayer, YouTubePlayerConstructorOptions } from '@/lib/youtube/iframe-api';

const navMocks = vi.hoisted(() => ({
  pathname: '/watch/youtube/dQw4w9WgXcQ',
  push: vi.fn(),
  refresh: vi.fn(),
  viewerUserId: null as string | null,
}));

vi.mock('next/navigation', () => ({
  usePathname: () => navMocks.pathname,
  useRouter: () => ({ push: navMocks.push, refresh: navMocks.refresh, prefetch: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children?: ReactNode; [k: string]: unknown }) => {
    const clean = { ...rest };
    delete clean.prefetch;
    return createElement('a', { href, ...clean }, children);
  },
}));
vi.mock('@/components/auth/viewer-provider', () => ({
  useViewer: () => ({ supabaseUserId: navMocks.viewerUserId, ready: true }),
}));
vi.mock('@/components/glass-backdrop', () => ({ GlassBackdrop: () => null }));
const saveLanguage = vi.hoisted(() => vi.fn(async () => ({ ok: true })));
vi.mock('@/lib/actions/profile', () => ({ saveAccountLanguageAction: saveLanguage }));
vi.mock('@/lib/actions/clips', () => ({
  toggleClipFavoriteAction: vi.fn(),
  toggleClipBlockAction: vi.fn(),
  toggleClipChannelBlockAction: vi.fn(),
}));
vi.mock('@/lib/search/category-index', () => ({
  loadCategoryIndex: vi.fn(async () => ({ items: [] })),
  searchCategoryIndex: vi.fn(() => []),
}));
vi.mock('@/lib/search/song-index', () => ({
  loadSongIndex: vi.fn(async () => ({ items: [] })),
  searchSongIndex: vi.fn(() => []),
}));
vi.mock('@/lib/client-query', () => ({
  createQueryCache: () => new Map(),
  useDebouncedJsonQuery: () => ({ data: { channels: [], streams: [] } }),
}));

class FakeYtErrorPlayer {
  static last: FakeYtErrorPlayer | null = null;
  constructor(
    readonly iframe: HTMLIFrameElement,
    readonly options: YouTubePlayerConstructorOptions,
  ) {
    FakeYtErrorPlayer.last = this;
  }
  getPlayerState = vi.fn(() => -1);
  getCurrentTime = vi.fn(() => 0);
  getDuration = vi.fn(() => 0);
  getVolume = vi.fn(() => 50);
  setVolume = vi.fn();
  mute = vi.fn();
  unMute = vi.fn();
  isMuted = vi.fn(() => false);
  playVideo = vi.fn();
  pauseVideo = vi.fn();
  seekTo = vi.fn();
  destroy = vi.fn(() => this.iframe.remove());
  triggerError(code: number) {
    this.options.events?.onError?.({ target: this as unknown as YouTubeIframePlayer, data: code });
  }
  triggerState(data: number) {
    this.options.events?.onStateChange?.({ target: this as unknown as YouTubeIframePlayer, data });
  }
}

vi.mock('@/lib/youtube/iframe-api', () => ({
  loadYouTubeIframeApi: async () => ({ Player: FakeYtErrorPlayer }),
}));

/**
 * Failure modes & expected outcomes for PR 3 chrome & watch UX regressions:
 * 1. The header carries no language control on /watch or Console routes: the
 *    watch toolbar (layout, multiview, notes) was crowded, so language moved to
 *    the sidebar foot row (components/console/sidebar-locale.test.tsx).
 * 2. YouTube Player displays a zero-quota escape card with direct YouTube link & Retry/Dismiss
 *    when `onError` fires, and mounts zero overlay nodes while healthy.
 * 3. ClipCard keeps its menu visible when signed out, exposing Share + X intent while hiding
 *    signed-in-only favorite/block items.
 * 4. HomeIntroStrip outputs empty HTML during SSR (TEMP-UNCACHE untouched), renders for signed-out
 *    first-time visitors post-hydration, and persists dismissal in localStorage.
 * 5. CommandPalette exposes /clips, /events, /category, /channels/chat, /notes, /history, /updates.
 */
describe('PR 3 chrome, watch reliability & discovery regressions', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    localStorage.clear();
    document.cookie = 'ts-locale=; Max-Age=0; Path=/';
    navMocks.pathname = '/watch/youtube/dQw4w9WgXcQ';
    navMocks.push.mockReset();
    navMocks.refresh.mockReset();
    navMocks.viewerUserId = null;
    FakeYtErrorPlayer.last = null;
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('HeaderActions renders no language control on /watch or Console routes', async () => {
    for (const pathname of ['/watch/youtube/dQw4w9WgXcQ', '/']) {
      navMocks.pathname = pathname;
      await act(async () => {
        root.render(
          <I18nProvider locale="zh-Hant">
            <HeaderActions userSlot={<span data-testid="user-slot" />} consoleThemeToggle={<span data-testid="theme" />} />
          </I18nProvider>,
        );
      });
      expect(host.querySelector('#watch-toolbar-slot')).not.toBeNull();
      expect(host.querySelector('[data-locale]')).toBeNull();
      expect(host.querySelector('select')).toBeNull();
      expect(host.querySelector('[role="group"]')).toBeNull();
      expect(host.querySelectorAll('button')).toHaveLength(0);
    }
  });

  it('YouTube Player shows an escape card on onError with direct YouTube link and hides when dismissed', async () => {
    await act(async () => {
      root.render(
        <I18nProvider locale="en">
          <Player
            platform="youtube"
            videoId="dQw4w9WgXcQ"
            channelHandle={null}
            autoPlay={false}
            muted={false}
            enableKeyboard={false}
            trackPlayback={false}
          />
        </I18nProvider>,
      );
    });

    // No error overlay mounted while healthy
    expect(host.querySelector('[role="alert"]')).toBeNull();

    const iframe = host.querySelector('iframe')!;
    await act(async () => { iframe.dispatchEvent(new Event('load')); });
    expect(FakeYtErrorPlayer.last).not.toBeNull();

    await act(async () => { FakeYtErrorPlayer.last!.triggerError(150); });

    const alert = host.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    const ytLink = alert!.querySelector<HTMLAnchorElement>('a[href="https://www.youtube.com/watch?v=dQw4w9WgXcQ"]');
    expect(ytLink).not.toBeNull();
    expect(ytLink!.target).toBe('_blank');

    // Dismiss hides overlay cleanly
    const dismissBtn = alert!.querySelector<HTMLButtonElement>('[data-action="dismiss"]');
    expect(dismissBtn).not.toBeNull();
    await act(async () => { dismissBtn!.click(); });
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('ClipCard exposes Share and X intent menu items even when signed out', async () => {
    const clip: ClipCardRow = {
      id: 'clip-1',
      platformVideoId: 'abcDEF12345',
      title: 'Funny Ace Clip',
      thumbnailUrl: null,
      durationSeconds: 30,
      isShort: false,
      publishedAt: '2026-11-20T00:00:00.000Z',
      language: 'ja',
      clipChannel: { id: 'cc-1', displayName: 'Clipper', avatarUrl: null, platformChannelId: 'UC123' },
      source: null,
      talents: [],
    };
    await act(async () => {
      root.render(
        <I18nProvider locale="en">
          <ClipCard clip={clip} signedIn={false} favorited={false} />
        </I18nProvider>,
      );
    });

    const trigger = host.querySelector<HTMLButtonElement>('.ts-clip-card__menu-btn');
    expect(trigger).not.toBeNull();
    await act(async () => { trigger!.click(); });

    const menu = document.body.querySelector<HTMLElement>('.ts-clip-menu');
    expect(menu).not.toBeNull();
    // Should include share + X share + YouTube link, and NOT include signed-in-only actions
    expect(menu!.querySelector('a[href^="https://x.com/intent/tweet"]')).not.toBeNull();
    expect(menu!.querySelector('[data-action="share"]')).not.toBeNull();
    expect(menu!.textContent).not.toContain('Hide clip');
  });

  it('HomeIntroStrip emits empty SSR HTML and renders dismissibly post-hydration for signed-out visitors', async () => {
    const ssr = renderToStaticMarkup(
      <I18nProvider locale="en">
        <HomeIntroStrip />
      </I18nProvider>,
    );
    expect(ssr).toBe('');

    await act(async () => {
      root.render(
        <I18nProvider locale="en">
          <HomeIntroStrip />
        </I18nProvider>,
      );
    });
    const strip = host.querySelector('.ts-home-intro');
    expect(strip).not.toBeNull();

    const dismiss = strip!.querySelector<HTMLButtonElement>('button');
    await act(async () => { dismiss!.click(); });
    expect(host.querySelector('.ts-home-intro')).toBeNull();
    expect(localStorage.getItem(HOME_INTRO_DISMISSED_KEY)).toBe('1');
  });

  it('CommandPalette includes /clips, /events, /category, /channels/chat, /notes, /history, /updates', async () => {
    await act(async () => {
      root.render(
        <I18nProvider locale="en">
          <CommandPalette open onClose={() => {}} />
        </I18nProvider>,
      );
    });
    const options = Array.from(document.querySelectorAll('[role="dialog"] [role="listbox"] [role="option"]'));
    for (const path of ['/clips', '/events', '/category', '/channels/chat', '/notes', '/history', '/updates']) {
      const option = options.find((row) => row.querySelector('.ts-cmdk-row__meta')?.textContent === path);
      expect(option, `Missing page option for ${path}`).toBeDefined();
      await act(async () => {
        option!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      });
      expect(navMocks.push).toHaveBeenLastCalledWith(path);
    }
  });

  it('share-menu.css hides .ts-watch-channel-group in desktop theater/multiview mode and restores mobile details', () => {
    const css = readFileSync(join(__dirname, 'share-menu.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(css).toMatch(/body\.theater-mode\s+\.ts-watch-channel-group\s*\{[^}]*display\s*:\s*none/i);
    expect(css).toMatch(
      /body\.theater-mode\s+#watch-shell\.ts-watch-mobile\s+\.ts-watch-channel-group\s*\{[^}]*display\s*:\s*flex/i,
    );
  });
});
