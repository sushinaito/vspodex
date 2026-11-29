import { afterEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type { SqlExecutor } from '@tsukimi/db';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('persisted Google quota guards', () => {
  it('hydrates once per Pacific day and keeps exhaustion through UTC midnight', async () => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-11T23:59:00Z'));
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { hydrateGuards } = await import('./guards');
    const { modelExhaustionRegistry } = await import('../model-exhaustion');
    const execute = vi.fn().mockResolvedValueOnce([
      { model: 'gemini', resetAt: '2026-09-12 07:00:00+00' },
    ]).mockResolvedValue([]);
    const db = { execute } as unknown as SqlExecutor;
    const tables = { block: false, exhaustion: true };
    await hydrateGuards(db, tables);
    const query = new PgDialect().sqlToQuery(execute.mock.calls[0]![0] as SQL);
    expect(query.params).toContain('2026-09-11');
    expect(query.sql).toContain('reset_at > now()');
    expect(modelExhaustionRegistry.isExhausted('gemini')).toBe(true);
    expect(modelExhaustionRegistry.resetAtFor(['gemini'])).toBe('2026-09-12T07:00:00.000Z');

    vi.setSystemTime(new Date('2026-09-12T00:01:00Z'));
    await hydrateGuards(db, tables);
    await hydrateGuards(db, tables);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(modelExhaustionRegistry.isExhausted('gemini')).toBe(true);

    vi.setSystemTime(new Date('2026-09-12T07:00:00Z'));
    await hydrateGuards(db, tables);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(modelExhaustionRegistry.isExhausted('gemini')).toBe(false);
    const next = new PgDialect().sqlToQuery(execute.mock.calls[1]![0] as SQL);
    expect(next.params).toContain('2026-09-12');
  });
});
