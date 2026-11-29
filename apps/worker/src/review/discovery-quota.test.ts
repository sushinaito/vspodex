import { PgDialect } from 'drizzle-orm/pg-core';
import type postgres from 'postgres';
import { afterEach, expect, it, vi } from 'vitest';
import { executeYouTubeCommit } from '@tsukimi/db';
import { reserveReverseYouTube } from '@tsukimi/db/d1';
import { createDiscoveryService } from './discovery';
import { createNativeDiscovery } from './discovery-native';
import { createProductionDiscovery } from './discovery-store';

vi.mock('./discovery', () => ({ createDiscoveryService: vi.fn() }));
vi.mock('../lib/db', () => ({ db: vi.fn() }));
vi.mock('@tsukimi/db', async importActual => ({
  ...await importActual<typeof import('@tsukimi/db')>(),
  executeYouTubeCommit: vi.fn(async () => []),
}));
vi.mock('@tsukimi/db/d1', () => ({
  createD1DiscoveryReaders: () => ({}),
  reserveReverseYouTube: vi.fn(async () => null),
}));

afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

it.each([
  [undefined, 10_000], ['invalid', 10_000], ['27500', 27_500], ['80000', 60_000],
] as const)('both discovery adapters reserve against the same grant for %s', async (setting, expected) => {
  vi.stubEnv('YOUTUBE_DAILY_QUOTA_LIMIT', setting);
  vi.stubEnv('YOUTUBE_API_KEYS', 'fixture-key123');
  const reader = vi.fn(async () => [{ allowed: true }]);
  createProductionDiscovery(reader as unknown as postgres.Sql);
  const [postgresPlan] = vi.mocked(createDiscoveryService).mock.calls[0]!;
  await postgresPlan.reserve('ordinary');
  const statement = vi.mocked(executeYouTubeCommit).mock.calls[0]![1];
  expect(new PgDialect().sqlToQuery(statement).params).toEqual(['ordinary', 'key123', expected]);

  const binding = {} as Parameters<typeof createNativeDiscovery>[0];
  createNativeDiscovery(binding);
  const [d1Plan] = vi.mocked(createDiscoveryService).mock.calls[1]!;
  await d1Plan.reserve('ordinary');
  expect(reserveReverseYouTube).toHaveBeenCalledWith(binding, 'ordinary', 'key123', expected);
});
