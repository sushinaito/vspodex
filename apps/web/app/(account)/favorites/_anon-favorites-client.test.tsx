// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AnonFavoritesClient } from './_anon-favorites-client';

const fav = vi.hoisted(() => ({ ids: new Set<string>() }));
vi.mock('@/components/auth/favorites-provider', () => ({
  useFavorites: () => ({ favoriteIds: fav.ids, ready: true, setFavorited: () => {} }),
}));
vi.mock('@/components/i18n-provider', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, className }: { href: string; children?: ReactNode; className?: string }) =>
    createElement('a', { href, className }, children),
}));

/**
 * Failure modes for the signed-out /favorites dashboard (PR #1672 review
 * round 1):
 * 1. `/api/streams/live` returns at most the 24 most-watched live streams. A
 *    followed channel live outside that list must not be presented as offline:
 *    when the list is full, or could not be read, the page says live status may
 *    be incomplete. A shorter list is every live stream, so no note is needed.
 * 2. A load cancelled before it finished (the last follow removed in another
 *    tab) must not latch: following again starts a new load instead of leaving
 *    the page on its skeleton until remount.
 */
const followed = { id: 'ch-followed', slug: 'followed', displayName: 'Followed', avatarUrl: null, primaryPlatform: 'youtube' };
function liveSlot(i: number, channelId = `ch-other-${i}`) {
  return {
    id: `s-${i}`, platform: 'youtube', platformVideoId: `v${i}`, title: `Stream ${i}`, thumbnailUrl: null,
    concurrentViewers: 100 - i, channel: { id: channelId, slug: channelId, displayName: channelId, avatarUrl: null },
  };
}
function json(body: unknown) {
  return Promise.resolve({ ok: true, json: async () => body });
}

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  fav.ids = new Set([followed.id]);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function renderWith(live: () => Promise<unknown>) {
  vi.stubGlobal('fetch', vi.fn((url: string) => (url === '/api/channels/index' ? json({ channels: [followed] }) : live())));
  await act(async () => root.render(<AnonFavoritesClient />));
  await act(async () => { await Promise.resolve(); });
}

it('says live status may be incomplete when the live list is full', async () => {
  await renderWith(() => json({ items: Array.from({ length: 24 }, (_, i) => liveSlot(i)) }));
  expect(host.textContent).toContain('Followed');
  expect(host.textContent).toContain('favorites.anonLivePartial');
});

it('says live status may be incomplete when the live list could not be read', async () => {
  await renderWith(() => Promise.resolve({ ok: false, json: async () => ({}) }));
  expect(host.textContent).toContain('Followed');
  expect(host.textContent).toContain('favorites.anonLivePartial');
});

it('shows no note when the live list holds every live stream, and marks a followed live channel', async () => {
  await renderWith(() => json({ items: [liveSlot(0), liveSlot(1, followed.id)] }));
  expect(host.textContent).not.toContain('favorites.anonLivePartial');
  expect(host.querySelector('.ts-fol-channel.is-live')?.textContent).toContain('Followed');
  expect(host.textContent).toContain('favorites.sectionLive');
});

it('starts a new load after a cancelled one instead of staying on the skeleton', async () => {
  let calls = 0;
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    calls += 1;
    if (calls <= 2) {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      });
    }
    return url === '/api/channels/index' ? json({ channels: [followed] }) : json({ items: [] });
  });
  vi.stubGlobal('fetch', fetchMock);
  await act(async () => root.render(<AnonFavoritesClient />));
  expect(fetchMock).toHaveBeenCalledTimes(2);
  // The last follow is removed elsewhere while the load is in flight.
  fav.ids = new Set();
  await act(async () => root.render(<AnonFavoritesClient />));
  await act(async () => { await Promise.resolve(); });
  // Following again must load the dashboard.
  fav.ids = new Set([followed.id]);
  await act(async () => root.render(<AnonFavoritesClient />));
  await act(async () => { await Promise.resolve(); });
  expect(fetchMock).toHaveBeenCalledTimes(4);
  expect(host.querySelector('[aria-busy="true"]')).toBeNull();
  expect(host.textContent).toContain('Followed');
});
