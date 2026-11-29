import { beforeEach, expect, it, vi } from 'vitest';
const reads = vi.hoisted(() => ({ session: vi.fn(), favorites: vi.fn(), recentlyPlayed: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ getSession: reads.session }));
vi.mock('@/lib/clips/queries', () => ({ listFavoriteClips: reads.favorites }));
vi.mock('@/lib/listening-history/queries', () => ({ listRecentlyPlayed: reads.recentlyPlayed }));
vi.mock('@/lib/i18n-server', () => ({ getRequestLocale: async () => 'en', tFor: () => (key: string) => key }));
vi.mock('./_playlist-client', () => ({ PlaylistClient: 'playlist-client' }));
vi.mock('./_favorite-clips', () => ({ FavoriteClipsPlaylist: 'clip-playlist' }));
vi.mock('./_anon-playlist-client', () => ({ AnonPlaylistClient: 'anon-playlist' }));
vi.mock('next/navigation', () => ({ redirect: (href: string) => { throw new Error(href); } }));
import PlaylistPage from './page';

beforeEach(() => {
  vi.clearAllMocks();
  reads.session.mockResolvedValue({ profile: { id: 'owner' } });
  reads.favorites.mockResolvedValue({ clips: [], total: 60 });
  reads.recentlyPlayed.mockResolvedValue([]);
});
it('loads one unfiltered favorite page only when its playlist tab is opened', async () => {
  await PlaylistPage({ searchParams: Promise.resolve({}) });
  expect(reads.favorites).not.toHaveBeenCalled();
  reads.recentlyPlayed.mockClear();
  await PlaylistPage({ searchParams: Promise.resolve({ tab: 'clips', page: '2' }) });
  expect(reads.favorites).toHaveBeenCalledOnce();
  expect(reads.favorites).toHaveBeenCalledWith('owner', {}, 2);
  expect(reads.recentlyPlayed).not.toHaveBeenCalled();
});
it('requires authentication and recovers a page emptied by removal', async () => {
  reads.session.mockResolvedValue(null);
  await expect(PlaylistPage({ searchParams: Promise.resolve({ tab: 'clips' }) }))
    .rejects.toThrow('/login?next=%2Fplaylist%3Ftab%3Dclips');
  expect(reads.favorites).not.toHaveBeenCalled();
  reads.session.mockResolvedValue({ profile: { id: 'owner' } });
  reads.favorites.mockResolvedValue({ clips: [], total: 24 });
  await expect(PlaylistPage({ searchParams: Promise.resolve({ tab: 'clips', page: '2' }) }))
    .rejects.toThrow('/playlist?tab=clips');
});
