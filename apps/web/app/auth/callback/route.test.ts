import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LOCALE_COOKIE } from '@/lib/i18n';

const mocks = vi.hoisted(() => ({
  client: vi.fn(), exchange: vi.fn(), getDb: vi.fn(), rows: vi.fn(),
  insert: vi.fn(), inserted: vi.fn(), set: vi.fn(), where: vi.fn(),
}));
vi.mock('@/lib/supabase/server', () => ({ createSupabaseServerClient: mocks.client }));
vi.mock('@tsukimi/db', async (original) => ({ ...await original<object>(), getDb: mocks.getDb }));
import { GET } from './route';

const origin = 'https://example.test';
const request = (query: string, headers?: HeadersInit) => new NextRequest(`${origin}/auth/callback?${query}`, { headers });
const user = { id: 'provider-user', email: 'viewer@example.test', user_metadata: { full_name: 'Viewer' } };
beforeEach(() => {
  vi.resetAllMocks();
  mocks.client.mockResolvedValue({ auth: { exchangeCodeForSession: mocks.exchange } });
  mocks.exchange.mockResolvedValue({ data: { user }, error: null });
  mocks.rows.mockResolvedValue([{ id: 'profile', onboardedAt: new Date() }]);
  mocks.inserted.mockResolvedValue([{ id: 'profile', onboardedAt: null }]);
  mocks.insert.mockReturnValue({ onConflictDoNothing: () => ({ returning: mocks.inserted }) });
  mocks.set.mockReturnValue({ where: mocks.where });
  mocks.getDb.mockReturnValue({
    select: () => ({ from: () => ({ where: () => ({ limit: mocks.rows }) }) }),
    insert: () => ({ values: mocks.insert }),
    update: () => ({ set: mocks.set }),
  });
});

describe('OAuth callback routing', () => {
  it('rejects missing codes without auth or database requests', async () => {
    const response = await GET(request('next=/notes'));
    expect(response.headers.get('location')).toBe(`${origin}/login?error=missing_code`);
    expect(mocks.client).not.toHaveBeenCalled();
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  it.each([{ data: { user: null }, error: null }, { data: { user }, error: new Error('expired') }])('does not touch profiles after an unsuccessful exchange: %j', async (result) => {
    mocks.exchange.mockResolvedValue(result);
    const response = await GET(request('code=expired'));
    expect(response.headers.get('location')).toBe(`${origin}/login?error=exchange_failed`);
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  it('returns an onboarded viewer to the requested local page without profile writes', async () => {
    const response = await GET(request('code=valid&next=%2Fnotes%3Ftab%3Drecent'));
    expect(response.headers.get('location')).toBe(`${origin}/notes?tab=recent`);
    expect(mocks.exchange).toHaveBeenCalledWith('valid');
    expect(mocks.insert).not.toHaveBeenCalled();
    expect(mocks.set).not.toHaveBeenCalled();
  });

  it('never redirects a signed-in viewer to an attacker-provided origin', async () => {
    const response = await GET(request('code=valid&next=%2F%2Fevil.example%2Fsteal'));
    expect(response.headers.get('location')).toBe(`${origin}/`);
  });

  it('creates a new profile with the preferred locale and keeps the destination through onboarding', async () => {
    mocks.rows.mockResolvedValue([]);
    const response = await GET(request('code=valid&next=%2Fnotes', {
      cookie: `${LOCALE_COOKIE}=ja`, 'accept-language': 'en',
    }));
    expect(response.headers.get('location')).toBe(`${origin}/welcome?next=%2Fnotes`);
    expect(mocks.insert).toHaveBeenCalledWith({
      supabaseUserId: user.id, username: 'viewer', displayName: 'Viewer', avatarUrl: null, uiLanguage: 'ja',
    });
    expect(mocks.set).not.toHaveBeenCalled();
  });

  it('refreshes an unfinished profile locale and resumes onboarding without another insert', async () => {
    mocks.rows.mockResolvedValue([{ id: 'profile', onboardedAt: null }]);
    const response = await GET(request('code=valid', { 'accept-language': 'en' }));
    expect(response.headers.get('location')).toBe(`${origin}/welcome`);
    expect(mocks.set).toHaveBeenCalledWith({ uiLanguage: 'en' });
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it('reuses a simultaneous callback winner without overwriting its locale', async () => {
    mocks.rows.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'winner', onboardedAt: new Date() }]);
    mocks.inserted.mockResolvedValue([]);
    const response = await GET(request('code=valid&next=%2Fnotes'));
    expect(response.headers.get('location')).toBe(`${origin}/notes`);
    expect(mocks.insert).toHaveBeenCalledOnce();
    expect(mocks.set).not.toHaveBeenCalled();
  });

  it('bounds repeated username collisions and preserves a safe retry destination', async () => {
    mocks.rows.mockResolvedValue([]);
    mocks.inserted.mockResolvedValue([]);
    const response = await GET(request('code=valid&next=%2Fnotes'));
    expect(response.headers.get('location')).toBe(`${origin}/login?error=profile_setup_pending&next=%2Fnotes`);
    expect(mocks.insert).toHaveBeenCalledTimes(5);
    expect(mocks.rows).toHaveBeenCalledTimes(6);
  });

  it.each(['read', 'insert'])('returns a controlled failure for database %s errors', async (point) => {
    if (point === 'read') mocks.rows.mockRejectedValueOnce(new Error('offline'));
    else { mocks.rows.mockResolvedValue([]); mocks.inserted.mockRejectedValueOnce(new Error('23503')); }
    const response = await GET(request('code=valid&next=%2F%2Fevil.test'));
    expect(response.headers.get('location')).toBe(`${origin}/login?error=profile_setup_pending`);
    expect(mocks.insert.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('does not accept an arbitrary provider-metadata avatar URL', async () => {
    mocks.rows.mockResolvedValue([]);
    mocks.exchange.mockResolvedValue({ data: { user: { ...user, user_metadata: { avatar_url: 'https://tracking.invalid/avatar' } } }, error: null });
    await GET(request('code=valid'));
    expect(mocks.insert).toHaveBeenCalledWith(expect.objectContaining({ avatarUrl: null }));
  });
});
