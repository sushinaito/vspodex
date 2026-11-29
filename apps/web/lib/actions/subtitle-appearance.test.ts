import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DEFAULT_SUBTITLE_APPEARANCE } from '@/lib/subtitles/appearance';
const mocks = vi.hoisted(() => ({ session: vi.fn(), consume: vi.fn(), update: vi.fn(), set: vi.fn(), where: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.session }));
vi.mock('@/lib/security/rate-limit', () => ({ consume: mocks.consume }));
vi.mock('@tsukimi/db', async (original) => ({
  ...await original<typeof import('@tsukimi/db')>(),
  getDb: () => ({ update: mocks.update }),
}));
import { saveSubtitleAppearanceAction } from './subtitles';

describe('save subtitle appearance', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.session.mockResolvedValue({ profile: { id: 'current-viewer' } });
    mocks.consume.mockReturnValue({ allowed: true });
    mocks.update.mockReturnValue({ set: mocks.set });
    mocks.set.mockReturnValue({ where: mocks.where });
    mocks.where.mockResolvedValue(undefined);
  });
  it('rejects invalid input without any auth or database work', async () => {
    expect(await saveSubtitleAppearanceAction({ ...DEFAULT_SUBTITLE_APPEARANCE, fontSize: 1000 })).toEqual({ok: false});
    expect(mocks.session).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it('rejects guests and rate-limited saves without updating', async () => {
    mocks.session.mockResolvedValue(null);
    expect(await saveSubtitleAppearanceAction(DEFAULT_SUBTITLE_APPEARANCE)).toEqual({ok:false});
    mocks.session.mockResolvedValue({ profile: { id: 'current-viewer' } });
    mocks.consume.mockReturnValue({ allowed: false });
    expect(await saveSubtitleAppearanceAction(DEFAULT_SUBTITLE_APPEARANCE)).toEqual({ok:false});
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it('writes one bounded object only to the authenticated profile', async () => {
    expect(await saveSubtitleAppearanceAction(DEFAULT_SUBTITLE_APPEARANCE)).toEqual({ok:true});
    expect(mocks.update).toHaveBeenCalledOnce();
    expect(mocks.consume).toHaveBeenCalledWith('subtitle-appearance:current-viewer', 6, 60_000);
    expect(mocks.set).toHaveBeenCalledWith({subtitleAppearance: DEFAULT_SUBTITLE_APPEARANCE, updatedAt: expect.any(Date)});
    const query = new PgDialect().sqlToQuery(mocks.where.mock.calls[0]![0]);
    expect(query.sql).toContain('"user_profile"."id" =');
    expect(query.params).toEqual(['current-viewer']);
  });
  it('reports database failure without claiming the preferences were saved', async () => {
    mocks.where.mockRejectedValue(new Error('offline'));
    expect(await saveSubtitleAppearanceAction(DEFAULT_SUBTITLE_APPEARANCE)).toEqual({ok:false});
  });
});
