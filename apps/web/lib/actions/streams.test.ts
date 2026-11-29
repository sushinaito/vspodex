import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ session: vi.fn(), getDb: vi.fn(), set: vi.fn(), where: vi.fn(), revalidatePath: vi.fn(), revalidatePublicPath: vi.fn() }));
vi.mock('@/lib/auth/session', async (original) => ({ ...await original<object>(), getSession: mocks.session }));
vi.mock('@tsukimi/db', async (original) => ({ ...await original<object>(), getDb: mocks.getDb }));
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock('@/lib/cache/revalidate-public', () => ({ revalidatePublicPath: mocks.revalidatePublicPath }));
import { setStreamHiddenAction } from './streams';

const streamId = '00000000-0000-4000-8000-000000000001';
beforeEach(() => {
  vi.resetAllMocks();
  mocks.session.mockResolvedValue({ roles: ['admin'] });
  mocks.getDb.mockReturnValue({ update: () => ({ set: mocks.set }) });
  mocks.set.mockReturnValue({ where: mocks.where });
});

describe('manual stream visibility action', () => {
  it.each([null, { roles: [] }, { roles: ['moderator'] }])('rejects non-admins before mutations: %j', async (session) => {
    mocks.session.mockResolvedValue(session);
    await expect(setStreamHiddenAction(streamId, true)).rejects.toThrow('Not authorized.');
    expect(mocks.getDb).not.toHaveBeenCalled();
    expect(mocks.revalidatePublicPath).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it.each([[true, null], [false, 'manual_unhide']] as const)('persists moderator provenance when hidden=%s', async (isHidden, hiddenReason) => {
    await setStreamHiddenAction(streamId, isHidden);
    expect(mocks.set).toHaveBeenCalledWith({ isHidden, hiddenReason, updatedAt: expect.any(Date) });
    expect(new PgDialect().sqlToQuery(mocks.where.mock.calls[0]![0] as SQL).params).toEqual([streamId]);
    expect(mocks.revalidatePath).toHaveBeenCalledWith('/admin/streams');
    expect(mocks.revalidatePublicPath).toHaveBeenCalledWith('/');
  });

  it('does not invalidate pages when the database write fails', async () => {
    mocks.where.mockRejectedValue(new Error('offline'));
    await expect(setStreamHiddenAction(streamId, false)).rejects.toThrow('offline');
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
    expect(mocks.revalidatePublicPath).not.toHaveBeenCalled();
  });
});
