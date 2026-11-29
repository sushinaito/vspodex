import { AuthApiError, AuthRetryableFetchError, AuthSessionMissingError } from '@supabase/supabase-js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(), getUser: vi.fn(), getDb: vi.fn(), profile: vi.fn(), favorites: vi.fn(), music: vi.fn(),
}));
vi.mock('@/lib/supabase/server', () => ({ createSupabaseServerClient: mocks.createClient }));
vi.mock('@tsukimi/db', async (original) => ({ ...await original<object>(), getDb: mocks.getDb }));
vi.mock('@/lib/favorites/queries', () => ({ listFavoriteChannelIds: mocks.favorites }));
vi.mock('@/lib/music/queries', () => ({ getUserMusicPreference: mocks.music }));

// Exercise the real loadSession Auth -> profile path and the actual action export.
import { getSession, isAuthUnavailableError } from '@/lib/auth/session';
import { getStartupStateAction } from './startup';

const user = { data: { user: { id: 'auth-id', email: 'private@example.test' } }, error: null };
const rows = [{
  profile: { id: 'profile-id', displayName: 'Viewer', username: 'viewer', avatarUrl: null },
  role: 'admin',
}];
const musicPreference = { performanceId: null, autoplayEnabled: false, volume: 0.4, resumePositionSeconds: 0, track: null };
const degradedAuth = (error: unknown) => ({ data: { user: null }, error });
const settle = <T,>(p: Promise<T>) => p.then((v) => v, (e: unknown) => e);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  vi.stubEnv('TSUBAKI_DEV_AUTH', '0');
  vi.resetAllMocks();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  mocks.createClient.mockResolvedValue({ auth: { getUser: mocks.getUser } });
  mocks.getUser.mockResolvedValue(user);
  mocks.profile.mockResolvedValue(rows);
  mocks.getDb.mockReturnValue({
    select: () => ({ from: () => ({ leftJoin: () => ({ where: mocks.profile }) }) }),
  });
  mocks.favorites.mockResolvedValue(['channel-id']);
  mocks.music.mockResolvedValue(musicPreference);
});
afterEach(() => {
  const leaked = vi.getTimerCount();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  expect(leaked).toBe(0);
});

it('returns everything the chrome needs from one Auth call and one profile read, sequentially', async () => {
  const order: string[] = [];
  mocks.favorites.mockImplementation(async () => { order.push('favorites'); return ['channel-id']; });
  mocks.music.mockImplementation(async () => { order.push('music'); return musicPreference; });
  expect(await getStartupStateAction()).toEqual({
    ok: true,
    viewer: { profileId: 'profile-id', displayName: 'Viewer', avatarUrl: null, isAdmin: true },
    favoriteIds: ['channel-id'],
    musicPreference,
  });
  expect(mocks.getUser).toHaveBeenCalledOnce();
  expect(mocks.profile).toHaveBeenCalledOnce();
  expect(mocks.favorites.mock.calls).toEqual([['profile-id']]);
  expect(mocks.music.mock.calls).toEqual([['profile-id']]);
  expect(order).toEqual(['favorites', 'music']);
  expect(console.warn).not.toHaveBeenCalled();
});

it('answers a signed-out visitor without any database read', async () => {
  mocks.getUser.mockResolvedValue({ data: { user: null }, error: null });
  expect(await getStartupStateAction()).toEqual({ ok: true, viewer: null, favoriteIds: [], musicPreference: null });
  expect(mocks.getDb).not.toHaveBeenCalled();
});

it.each([
  ['a missing session', new AuthSessionMissingError()],
  ['a rejected refresh token', new AuthApiError('Invalid Refresh Token: Already Used', 400, 'refresh_token_already_used')],
])('treats %s as signed out, not as an outage', async (_label, error) => {
  mocks.getUser.mockResolvedValue(degradedAuth(error));
  expect(await getStartupStateAction()).toEqual({ ok: true, viewer: null, favoriteIds: [], musicPreference: null });
  expect(mocks.getDb).not.toHaveBeenCalled();
});

it.each([
  ['a transport failure', new AuthRetryableFetchError('fetch failed', 0)],
  ['an upstream 503', new AuthApiError('service unavailable', 503, 'unexpected_failure')],
])('reports %s as auth-unavailable instead of repainting the viewer as anonymous', async (_label, error) => {
  mocks.getUser.mockResolvedValue(degradedAuth(error));
  expect(await getStartupStateAction()).toEqual({ ok: false, reason: 'auth-unavailable' });
  expect(mocks.getDb).not.toHaveBeenCalled();
  expect(console.warn).not.toHaveBeenCalled();
});

it('times out a stalled Auth call and never dispatches the profile read after a late answer', async () => {
  const auth = Promise.withResolvers<typeof user>();
  mocks.getUser.mockReturnValue(auth.promise);
  const result = getStartupStateAction();
  await vi.advanceTimersByTimeAsync(7_999);
  expect(mocks.getDb).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(await result).toEqual({ ok: false, reason: 'timeout' });
  expect(vi.mocked(console.warn).mock.calls[0]?.[1]).toMatchObject({ action: 'startup', phase: 'auth' });
  auth.resolve(user);
  await vi.advanceTimersByTimeAsync(1);
  expect(mocks.getDb).not.toHaveBeenCalled();
  expect(mocks.favorites).not.toHaveBeenCalled();
  expect(console.warn).toHaveBeenCalledOnce();
});

it('spends the remaining budget on the profile read and blocks the reads after it', async () => {
  const profile = Promise.withResolvers<typeof rows>();
  mocks.profile.mockReturnValue(profile.promise);
  const result = getStartupStateAction();
  await vi.advanceTimersByTimeAsync(8_000);
  expect(await result).toEqual({ ok: false, reason: 'timeout' });
  expect(vi.mocked(console.warn).mock.calls[0]?.[1]).toMatchObject({ phase: 'db:profile' });
  profile.resolve(rows);
  await vi.advanceTimersByTimeAsync(1);
  expect(mocks.favorites).not.toHaveBeenCalled();
  expect(mocks.music).not.toHaveBeenCalled();
});

it('times out a stalled favourites read without starting the preference read', async () => {
  mocks.favorites.mockReturnValue(new Promise(() => {}));
  const result = getStartupStateAction();
  await vi.advanceTimersByTimeAsync(8_000);
  expect(await result).toEqual({ ok: false, reason: 'timeout' });
  expect(vi.mocked(console.warn).mock.calls[0]?.[1]).toMatchObject({ phase: 'db:favorites' });
  expect(mocks.music).not.toHaveBeenCalled();
});

it('rethrows genuine errors with no retry and no timeout diagnostic', async () => {
  const error = new TypeError('unexpected profile failure');
  mocks.profile.mockRejectedValue(error);
  expect(await settle(getStartupStateAction())).toBe(error);
  await vi.advanceTimersByTimeAsync(8_000);
  expect(mocks.profile).toHaveBeenCalledOnce();
  expect(console.warn).not.toHaveBeenCalled();
});

it('bounds getSession outside the action to the Auth budget and keeps the anonymous fallback', async () => {
  mocks.getUser.mockReturnValue(new Promise(() => {}));
  const session = getSession();
  await vi.advanceTimersByTimeAsync(7_999);
  expect(console.warn).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(await session).toBeNull();
  expect(vi.mocked(console.warn).mock.calls).toEqual([['[supabase-auth:timeout]', { deadlineMs: 8_000 }]]);
});

it('reads an Auth transport error in render code as anonymous, never as a throw', async () => {
  mocks.getUser.mockResolvedValue(degradedAuth(new AuthRetryableFetchError('fetch failed', 0)));
  expect(await getSession()).toBeNull();
  expect(console.warn).not.toHaveBeenCalled();
});

it('classifies Auth errors', () => {
  expect(isAuthUnavailableError(new AuthRetryableFetchError('fetch failed', 0))).toBe(true);
  expect(isAuthUnavailableError(new AuthApiError('Supabase Auth exceeded 8000ms', 408, 'auth_timeout'))).toBe(true);
  expect(isAuthUnavailableError(new AuthApiError('bad gateway', 502, 'unexpected_failure'))).toBe(true);
  expect(isAuthUnavailableError(new AuthApiError('invalid', 401, 'bad_jwt'))).toBe(false);
  expect(isAuthUnavailableError(new AuthSessionMissingError())).toBe(false);
  expect(isAuthUnavailableError(new Error('other'))).toBe(false);
});
