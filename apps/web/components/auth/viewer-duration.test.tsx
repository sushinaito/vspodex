// @vitest-environment jsdom
import { act, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  startup: vi.fn(), cached: vi.fn(), writeCached: vi.fn(), setIdentity: vi.fn(), confirmIdentity: vi.fn(), mounts: 0,
  playerMounts: [] as Array<{ uid: string | null; initial: unknown }>,
  authChanged: null as null | ((_event: string, session: { user: { id: string } } | null) => void),
}));
vi.mock('@/lib/supabase/client', () => ({ createSupabaseBrowserClient: () => ({ auth: {
  getSession: async () => ({ data: { session: { user: { id: 'a' } } } }),
  onAuthStateChange: (callback: typeof state.authChanged) => {
    state.authChanged = callback;
    return { data: { sub: null, subscription: { unsubscribe: vi.fn() } } };
  },
} }) }));
vi.mock('@/lib/actions/startup', () => ({ getStartupStateAction: state.startup }));
vi.mock('@/lib/auth/client-cache', () => ({
  clearChromeIdentityCaches: vi.fn(), readCachedViewerProfile: state.cached, writeCachedViewerProfile: state.writeCached,
}));
vi.mock('@/lib/music/duration-reporter', () => ({
  setDurationReportingIdentity: state.setIdentity, confirmDurationReportingIdentity: state.confirmIdentity,
}));
vi.mock('@/components/music-player', () => ({ MusicPlayer: ({ preference }: { preference: unknown }) => {
  const { supabaseUserId } = useViewer();
  const [initial] = useState(preference);
  useEffect(() => { state.playerMounts.push({ uid: supabaseUserId, initial }); }, [supabaseUserId, initial]);
  return null;
} }));
import { STARTUP_RETRY_MIN_GAP_MS, ViewerProvider, useViewer } from './viewer-provider';
import { MusicPlayerSlot } from '@/components/music-player-slot';

const admin = { profileId: 'profile-a', displayName: 'Admin', avatarUrl: null, isAdmin: true };
const ok = (viewer: typeof admin | null) => ({ ok: true as const, viewer, favoriteIds: ['c1'], musicPreference: null });
let root: Root;
let host: HTMLDivElement;
function Child() {
  const viewer = useViewer();
  useEffect(() => { state.mounts += 1; }, []);
  return (
    <div
      data-can-persist={String(viewer.canPersistCatalogDuration)}
      data-startup={viewer.startup}
      data-name={viewer.profile?.displayName ?? ''}
      data-profile-ready={String(viewer.profileReady)}
      data-fav-ready={String(viewer.favoritesReady)}
      data-favs={[...viewer.favoriteIds].join(',')}
    >
      <iframe title="unchanged-player" />
    </div>
  );
}
const read = (attr: string) => host.querySelector('[data-startup]')?.getAttribute(attr);
beforeEach(() => {
  vi.clearAllMocks(); state.mounts = 0; state.playerMounts.length = 0;
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  state.cached.mockReturnValue(admin);
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); });
const mount = () => act(async () => { root.render(<ViewerProvider><Child /></ViewerProvider>); });

it('cached admin cannot admit writes; a successful read does not remount the iframe', async () => {
  let finish!: (value: ReturnType<typeof ok>) => void;
  state.startup.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  await mount();
  const iframe = host.querySelector('iframe');
  expect(read('data-can-persist')).toBe('false');
  expect(read('data-name')).toBe('Admin');
  expect(read('data-fav-ready')).toBe('false');
  expect(state.confirmIdentity).not.toHaveBeenCalled();
  await act(async () => { finish(ok(admin)); });
  expect(read('data-can-persist')).toBe('true');
  expect(read('data-startup')).toBe('ready');
  expect(read('data-fav-ready')).toBe('true');
  expect(read('data-favs')).toBe('c1');
  expect(state.confirmIdentity).toHaveBeenCalledWith('a', true);
  expect(state.startup).toHaveBeenCalledOnce();
  expect(host.querySelector('iframe')).toBe(iframe); expect(state.mounts).toBe(1);
});

it('a rejected read keeps cached chrome from becoming a duration permission', async () => {
  state.startup.mockRejectedValue(new Error('offline'));
  await mount();
  expect(read('data-can-persist')).toBe('false');
  expect(read('data-startup')).toBe('degraded');
  expect(state.confirmIdentity).toHaveBeenCalledWith('a', false);
  expect(state.confirmIdentity).not.toHaveBeenCalledWith('a', true);
});

it('a degraded answer keeps the cached paint, settles the slot, and leaves favourites unknown', async () => {
  state.startup.mockResolvedValue({ ok: false, reason: 'timeout' });
  await mount();
  expect(read('data-startup')).toBe('degraded');
  expect(read('data-profile-ready')).toBe('true');
  expect(read('data-name')).toBe('Admin');
  expect(read('data-fav-ready')).toBe('false');
  expect(state.writeCached).not.toHaveBeenCalled();
  expect(state.confirmIdentity).toHaveBeenCalledWith('a', false);
});

it('a degraded answer with nothing cached still settles as signed in, never anonymous', async () => {
  state.cached.mockReturnValue(null);
  state.startup.mockResolvedValue({ ok: false, reason: 'auth-unavailable' });
  await mount();
  expect(read('data-profile-ready')).toBe('true');
  expect(read('data-name')).toBe('');
  expect(read('data-startup')).toBe('degraded');
  expect(state.writeCached).not.toHaveBeenCalled();
});

it('the server saying "no session" is a real answer: cache dropped, favourites settled empty', async () => {
  state.startup.mockResolvedValue(ok(null));
  await mount();
  expect(read('data-name')).toBe('');
  expect(read('data-startup')).toBe('ready');
  expect(read('data-fav-ready')).toBe('true');
  expect(state.writeCached).toHaveBeenCalledWith('a', null);
});

it('retries a degraded read on visibility, at most once per gap, and stops once it succeeds', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
  state.startup.mockResolvedValueOnce({ ok: false, reason: 'timeout' }).mockResolvedValue(ok(admin));
  await mount();
  expect(state.startup).toHaveBeenCalledOnce();
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(state.startup).toHaveBeenCalledOnce();
  now.mockReturnValue(1_000_000 + STARTUP_RETRY_MIN_GAP_MS);
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(state.startup).toHaveBeenCalledTimes(2);
  expect(read('data-startup')).toBe('ready');
  now.mockReturnValue(1_000_000 + 2 * STARTUP_RETRY_MIN_GAP_MS);
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(state.startup).toHaveBeenCalledTimes(2);
});

it('never mounts the next account\'s player, or paints its chrome, with the previous account\'s state', async () => {
  const preference = { performanceId: 'a-private-track', autoplayEnabled: true, volume: 80, resumePositionSeconds: 10, track: null };
  state.cached.mockReturnValue(null);
  state.startup.mockResolvedValueOnce({ ...ok(admin), favoriteIds: ['a-favorite'], musicPreference: preference });
  await act(async () => { root.render(<ViewerProvider><Child /><MusicPlayerSlot /></ViewerProvider>); });
  expect(read('data-favs')).toBe('a-favorite');
  // a's player mounted before its preference resolved and then received it as a prop.
  expect(state.playerMounts.filter((m) => m.uid === 'a')).toEqual([{ uid: 'a', initial: null }]);

  state.startup.mockReturnValue(new Promise(() => {}));
  await act(async () => { state.authChanged!('SIGNED_IN', { user: { id: 'b' } }); });
  // The very first render for b sees nothing of a: no favourites, no name, no preference.
  expect(read('data-name')).toBe('');
  expect(read('data-favs')).toBe('');
  expect(read('data-fav-ready')).toBe('false');
  expect(read('data-profile-ready')).toBe('false');
  const forB = state.playerMounts.filter((m) => m.uid === 'b');
  expect(forB).toHaveLength(1);
  expect(forB[0]?.initial).toBeNull();
});
