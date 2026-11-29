import { beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({
  session: null as null | { supabaseUserId: string; roles: string[] },
  getSession: vi.fn(), getDb: vi.fn(), consume: vi.fn(), update: vi.fn(),
  duration: null as number | null,
}));
vi.mock('@/lib/auth/session', () => ({ getSession: state.getSession, isAdmin: (s: typeof state.session) => !!s?.roles.includes('admin') }));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('@/lib/security/rate-limit', () => ({ consume: state.consume, ipFromHeaders: () => 'shared-ip' }));
vi.mock('@/lib/cache/revalidate-public', () => ({ revalidatePublicPath: vi.fn() }));
vi.mock('@/lib/music/queries', () => ({ getMusicTrackByPerformanceId: vi.fn() }));
vi.mock('@tsukimi/db', async (original) => ({ ...await original<object>(), getDb: state.getDb }));
// Test the actual server boundary, not the player's client admission facade.
import { recordPerformanceDurationAction } from './music-server';
const input = { performanceId: '00000000-0000-4000-8000-000000000001', durationSeconds: 180 };
beforeEach(() => {
  vi.clearAllMocks(); state.session = null; state.duration = null;
  state.consume.mockReturnValue({ allowed: true });
  state.getSession.mockImplementation(async () => state.session);
  state.getDb.mockImplementation(() => ({
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ id: input.performanceId, durationSeconds: state.duration }] }) }) }),
    update: state.update.mockReturnValue({ set: () => ({ where: async () => [] }) }),
  }));
});
describe('shared duration authorization and separate allowances', () => {
  it.each([null, { supabaseUserId: 'viewer', roles: [] }, { supabaseUserId: 'moderator', roles: ['moderator'] }])('rejects %j before catalog access or admin budgets', async (session) => {
    state.session = session;
    expect(await recordPerformanceDurationAction(input)).toEqual({ ok: false, code: 'FORBIDDEN', error: 'Admin only.' });
    expect(state.getDb).not.toHaveBeenCalled();
    expect(state.consume.mock.calls.map(([key]) => key)).toEqual(['music-duration-ingress:shared-ip']);
  });
  it.each([null, 179])('allows authorized NULL-fill or correction from %j', async (duration) => {
    state.session = { supabaseUserId: 'admin', roles: ['admin'] }; state.duration = duration;
    expect(await recordPerformanceDurationAction(input)).toEqual({ ok: true, updated: true });
    expect(state.update).toHaveBeenCalledOnce();
    expect(state.consume.mock.calls.map(([key]) => key)).toEqual(['music-duration-ingress:shared-ip', 'music-duration-lookup:admin', 'music-duration-write:admin']);
  });
  it('does not consume write budget or update an identical duration', async () => {
    state.session = { supabaseUserId: 'admin', roles: ['admin'] }; state.duration = 180;
    expect(await recordPerformanceDurationAction(input)).toEqual({ ok: true, updated: false });
    expect(state.update).not.toHaveBeenCalled();
    expect(state.consume.mock.calls.map(([key]) => key)).toEqual(['music-duration-ingress:shared-ip', 'music-duration-lookup:admin']);
  });
  it('bounds malformed and ingress-rejected calls before authentication', async () => {
    expect((await recordPerformanceDurationAction({ ...input, durationSeconds: -1 })).ok).toBe(false);
    expect(state.consume).not.toHaveBeenCalled();
    state.consume.mockReturnValue({ allowed: false });
    expect((await recordPerformanceDurationAction(input)).ok).toBe(false);
    expect(state.getSession).not.toHaveBeenCalled(); expect(state.getDb).not.toHaveBeenCalled();
  });
  it.each(['music-duration-lookup:admin', 'music-duration-write:admin'])('honors exhausted %s', async (blocked) => {
    state.session = { supabaseUserId: 'admin', roles: ['admin'] };
    state.consume.mockImplementation((key) => ({ allowed: key !== blocked }));
    expect(await recordPerformanceDurationAction(input)).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
    expect(state.update).not.toHaveBeenCalled();
  });
});
