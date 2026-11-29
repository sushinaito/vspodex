import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  profile: vi.fn(), consume: vi.fn(), getDb: vi.fn(), existing: vi.fn(), del: vi.fn(), insert: vi.fn(),
  revalidatePath: vi.fn(), revalidatePublicPath: vi.fn(),
}));
vi.mock('./kernel', () => ({ requireProfile: mocks.profile }));
vi.mock('@/lib/security/rate-limit', () => ({ consume: mocks.consume }));
vi.mock('@tsukimi/db', async (original) => ({ ...await original<object>(), getDb: mocks.getDb }));
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock('@/lib/cache/revalidate-public', () => ({ revalidatePublicPath: mocks.revalidatePublicPath }));
import { toggleFavoriteAction } from './favorites';

const channelId = '00000000-0000-4000-8000-00000000000c';

function dbWith(existing: Array<{ id: string }>) {
  mocks.existing.mockResolvedValue(existing);
  mocks.getDb.mockReturnValue({
    select: () => ({
      from: () => ({
        // The existence probe ends in .limit(1); the MAX/COUNT probe is awaited directly.
        where: () => Object.assign(Promise.resolve([{ max: 2, n: 3 }]), { limit: mocks.existing }),
      }),
    }),
    delete: () => ({ where: mocks.del }),
    insert: () => ({ values: mocks.insert }),
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.profile.mockResolvedValue({ id: 'profile-id' });
  mocks.consume.mockReturnValue({ allowed: true });
  mocks.del.mockResolvedValue(undefined);
  mocks.insert.mockResolvedValue(undefined);
});

it('a "follow" intent on an already-followed channel changes nothing', async () => {
  dbWith([{ id: 'row' }]);
  await expect(toggleFavoriteAction(channelId, 'follow')).resolves.toEqual({ favorited: true });
  expect(mocks.del).not.toHaveBeenCalled();
  expect(mocks.insert).not.toHaveBeenCalled();
  expect(mocks.revalidatePath).not.toHaveBeenCalled();
});

it('an "unfollow" intent on a channel not followed changes nothing', async () => {
  dbWith([]);
  await expect(toggleFavoriteAction(channelId, 'unfollow')).resolves.toEqual({ favorited: false });
  expect(mocks.insert).not.toHaveBeenCalled();
  expect(mocks.del).not.toHaveBeenCalled();
});

it('intents that match the server state still toggle it', async () => {
  dbWith([{ id: 'row' }]);
  await expect(toggleFavoriteAction(channelId, 'unfollow')).resolves.toEqual({ favorited: false });
  expect(mocks.del).toHaveBeenCalledOnce();
  dbWith([]);
  await expect(toggleFavoriteAction(channelId, 'follow')).resolves.toEqual({ favorited: true });
  expect(mocks.insert).toHaveBeenCalledWith({ userId: 'profile-id', channelId, displayOrder: 3 });
});

it('without an intent the legacy toggle still flips the row', async () => {
  dbWith([{ id: 'row' }]);
  await expect(toggleFavoriteAction(channelId)).resolves.toEqual({ favorited: false });
  expect(mocks.del).toHaveBeenCalledOnce();
});
