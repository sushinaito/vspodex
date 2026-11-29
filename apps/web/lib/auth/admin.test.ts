import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ session: null as null | { roles: string[] }, db: vi.fn(), count: vi.fn(), redirectedTo: null as string | null }));
vi.mock('@/lib/auth/session', () => ({
  getSession: async () => state.session,
  isAdmin: (session: typeof state.session) => !!session?.roles.includes('admin'),
}));
vi.mock('next/navigation', () => ({ redirect: (to: string) => { state.redirectedTo = to; throw new Error('REDIRECT'); }, notFound: vi.fn() }));
vi.mock('@/lib/i18n-server', () => ({ getRequestLocale: async () => 'en', tFor: () => (key: string) => key }));
vi.mock('@tsukimi/db', async (original) => ({ ...await original<object>(), getDb: state.db }));
vi.mock('@/lib/music/review-queries', () => ({
  countPendingPerformances: state.count,
  reasonBreakdown: async () => [],
  listPendingPerformances: async () => ({ rows: [], pageSize: 20 }),
}));
const pages = {
  'channels/new/page.tsx': () => import('../../app/(account)/admin/channels/new/page'),
  'channels/page.tsx': () => import('../../app/(account)/admin/channels/page'),
  'collaborators/page.tsx': () => import('../../app/(account)/admin/collaborators/page'),
  'external-streamers/page.tsx': () => import('../../app/(account)/admin/external-streamers/page'),
  'music/review/page.tsx': () => import('../../app/(account)/admin/music/review/page'),
  'page.tsx': () => import('../../app/(account)/admin/page'),
  'quota/page.tsx': () => import('../../app/(account)/admin/quota/page'),
  'songs/[id]/page.tsx': () => import('../../app/(account)/admin/songs/[id]/page'),
  'songs/merge/page.tsx': () => import('../../app/(account)/admin/songs/merge/page'),
  'streams/page.tsx': () => import('../../app/(account)/admin/streams/page'),
};

beforeEach(() => { state.session = null; state.redirectedTo = null; vi.clearAllMocks(); state.count.mockResolvedValue(0); });
describe('admin RSC leaves without their layout', () => {
  for (const [path, load] of Object.entries(pages)) {
    it.each([null, { roles: [] }, { roles: ['moderator'] }])(`denies ${path} before data access: %j`, async (session) => {
      state.session = session;
      const page = await load() as { default: (props: object) => Promise<unknown> };
      await expect(page.default({ params: Promise.resolve({ id: 'bad-id' }), searchParams: Promise.resolve({}) })).rejects.toThrow('REDIRECT');
      expect(state.db).not.toHaveBeenCalled();
      expect(state.count).not.toHaveBeenCalled();
    });
  }
  it('sends a signed-out visitor to login and back, and a non-admin home', async () => {
    const { requireAdminPage } = await import('./admin');
    await expect(requireAdminPage()).rejects.toThrow('REDIRECT');
    expect(state.redirectedTo).toBe('/login?next=%2Fadmin');
    state.session = { roles: [] };
    await expect(requireAdminPage()).rejects.toThrow('REDIRECT');
    expect(state.redirectedTo).toBe('/');
  });
  it('allows an admin to render the form and review data', async () => {
    state.session = { roles: ['admin'] };
    const form = await import('../../app/(account)/admin/channels/new/page');
    expect(await form.default()).toBeTruthy();
    const review = await import('../../app/(account)/admin/music/review/page');
    expect(await review.default({ searchParams: Promise.resolve({}) })).toBeTruthy();
    expect(state.count).toHaveBeenCalledOnce();
  });
});
