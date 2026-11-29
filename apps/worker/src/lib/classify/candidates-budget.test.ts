import { afterEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type { SqlExecutor } from '@tsukimi/db';
import { pickCandidates } from './candidates';

afterEach(() => vi.unstubAllEnvs());

describe('classifier candidate query budget', () => {
  it.each([false, true])('uses one statement with capped backlog accounting (blocks=%s)', async (excludeBlocked) => {
    vi.stubEnv('BACKLOG_CLASSIFY_DAILY_CAP', '150');
    vi.stubEnv('RECENT_ENDED_DAYS', '3');
    const execute = vi.fn().mockResolvedValue([]);
    await expect(pickCandidates({ execute } as unknown as SqlExecutor, 5, 'test-model', excludeBlocked)).resolves.toEqual([]);
    expect(execute).toHaveBeenCalledTimes(1);
    const query = new PgDialect().sqlToQuery(execute.mock.calls[0]![0] as SQL);
    expect(query.sql).toContain('AS used_backlog');
    expect(query.sql).toContain('SELECT count(*) <');
    expect(query.sql).toContain('classified.classified_at >= date_trunc');
    expect(query.sql).toContain("now() AT TIME ZONE 'UTC'");
    expect(query.sql.match(/LIMIT/g)).toHaveLength(2);
    expect(query.params).toContain(150);
    expect(query.params.at(-1)).toBe(5);
    expect(query.sql.includes('FROM stream_classify_block')).toBe(excludeBlocked);
    expect(query.params.includes('test-model')).toBe(excludeBlocked);
  });

  it('preserves raw timestamp hydration and priority fields', async () => {
    const row = {
      id: 'stream', channelId: 'channel', title: 'title', description: null, gameNameRaw: null,
      scheduledStartAt: null, actualStartAt: '2026-09-05T08:00:00Z', actualEndAt: null,
      status: 'live', createdAt: '2026-09-04T08:00:00Z', thumbnailUrl: null,
      hostName: 'host', hostSlug: 'host', tier: 0,
    };
    const execute = vi.fn().mockResolvedValue([row]);
    const result = await pickCandidates({ execute } as unknown as SqlExecutor, 5, 'test-model', true);
    expect(result[0]!.actualStartAt).toEqual(new Date(row.actualStartAt));
    expect(result[0]!.createdAt).toEqual(new Date(row.createdAt));
    expect(result[0]!.scheduledStartAt).toBeNull();
    expect(result[0]!.tier).toBe(0);
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
