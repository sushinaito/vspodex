// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parseClipArchiveFilters } from '@/lib/clips/filters';
import { ClipsClient } from './_clips-client';
import { I18nProvider } from '@/components/i18n-provider';
import type { ClipCardRow } from '@/lib/clips/queries';
const state = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: state.push }) }));
vi.mock('next/link', () => ({ default: ({ prefetch, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { prefetch?: boolean }) => { void prefetch; return <a {...props} />; } }));
vi.mock('@/components/clips/clip-card', () => ({ ClipCard: ({ clip, onFavoriteChanged }: { clip: ClipCardRow; onFavoriteChanged: (favorite: boolean) => void }) => <button onClick={() => onFavoriteChanged(false)}>{clip.title}</button> }));
let root: Root; let container: HTMLDivElement;
beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); vi.clearAllMocks(); container = document.createElement('div'); document.body.append(container); root = createRoot(container); });
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });
it('shows an older saved result, removes it after successful unfavorite, and navigates modes by URL', async () => {
  const clip = { id: 'old', title: 'Old saved clip', clipChannel: { id: 'clipper' } } as ClipCardRow;
  await act(async () => root.render(<I18nProvider locale="en"><ClipsClient clips={[clip]} talents={[]} userState={{ favoriteIds: ['old'], blockedClipIds: [], blockedChannelIds: [] }} signedIn favoritesOnly activeLanguage="all" activeShorts="all" archive={parseClipArchiveFilters({ range: 'all' })} currentYear={2026} /></I18nProvider>));
  const old = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Old saved clip')!;
  expect(old).toBeDefined(); await act(async () => old.click()); expect(container.textContent).not.toContain('Old saved clip');
  await act(async () => container.querySelector<HTMLButtonElement>('.ts-clips__favtoggle')!.click());
  expect(state.push).toHaveBeenCalledWith('/clips?lang=all&range=all', { scroll: false });
});

it('uses the shared year/member menu and clears every filter without resetting to seven days', async () => {
  await act(async () => root.render(<I18nProvider locale="en"><ClipsClient
    clips={[]} talents={[{ id: 'a', slug: 'a', displayName: 'Alpha', avatarUrl: null }, { id: 'b', slug: 'b', displayName: 'Beta', avatarUrl: null }]}
    userState={null} signedIn activeLanguage="ja" activeShorts="only" favoritesOnly
    archive={parseClipArchiveFilters({ year: '2025', member: 'a', page: '3' })} currentYear={2026}
  /></I18nProvider>));
  expect(container.querySelector('.ts-clips__talent-rail')).toBeNull();
  const button = (text: string) => [...container.querySelectorAll('button')].find((el) => el.textContent?.includes(text))!;
  await act(async () => button('Time').click());
  const link = (text: string) => [...container.querySelectorAll('a')].find((el) => el.textContent === text)!;
  expect(link('2026').href).toContain('year=2026');
  expect(container.querySelectorAll('input[type="date"]')).toHaveLength(2);
  await act(async () => button('Member').click());
  expect(new URL(link('Beta').href).searchParams.get('member')).toBe('a,b');
  expect(link('Beta').href).not.toContain('page=');
  const clear = new URL(link('Clear all').href);
  expect(Object.fromEntries(clear.searchParams)).toEqual({ favorites: '1', lang: 'all', range: 'all' });
});
