import { beforeEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ shared: vi.fn(), session: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ getSession: state.session }));
vi.mock('@/lib/actions/playlists', () => ({ getSharedMusicPlaylistAction: state.shared }));
vi.mock('@/lib/i18n-server', () => ({ getRequestLocale: async () => 'en', tFor: () => (key: string) => key }));
vi.mock('@/components/console/page-shell', () => ({ ConsolePageShell: 'main' }));
vi.mock('./_import-button', () => ({ ImportSharedPlaylistButton: 'button' }));
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('not-found'); } }));
import Page, { generateMetadata } from './page';
beforeEach(() => { vi.clearAllMocks(); state.session.mockResolvedValue(null); });
it('marks every shared token noindex/nofollow without looking up the playlist', async () => {
  const metadata = await generateMetadata({ params: Promise.resolve({ token: 'fixture' }) });
  expect(metadata.robots).toEqual({ index: false, follow: false });
  expect(state.shared).not.toHaveBeenCalled(); expect(state.session).not.toHaveBeenCalled();
});
it('does not render content when the shared-playlist action rejects the token', async () => {
  state.shared.mockResolvedValue({ ok: false, error: 'not found' });
  await expect(Page({ params: Promise.resolve({ token: 'rejected-token' }) })).rejects.toThrow('not-found');
});
