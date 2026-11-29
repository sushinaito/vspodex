import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
const state = vi.hoisted(() => ({ getDb: vi.fn(), execute: vi.fn(), consume: vi.fn() }));
vi.mock('@tsukimi/db', async (original) => ({ ...await original<object>(), getDb: state.getDb }));
vi.mock('@/lib/security/rate-limit', () => ({ consume: state.consume }));
import { recordPlay, MAX_RECENT_PLAYS } from './queries';
beforeEach(() => {
  vi.clearAllMocks(); state.consume.mockReturnValue({ allowed: true });
  state.getDb.mockReturnValue({ transaction: async (fn: (tx: unknown) => unknown) => fn({ execute: state.execute }) });
});
describe('bounded best-effort play history', () => {
  it('does no database work for missing identifiers or process-limit exhaustion', async () => {
    expect(await recordPlay({ userId: 'user' })).toBe(false);
    state.consume.mockReturnValue({ allowed: false });
    expect(await recordPlay({ userId: 'user', trackKey: 'video+120' })).toBe(false);
    expect(state.getDb).not.toHaveBeenCalled();
  });
  it('does not attempt mutation when another transaction holds the user lock', async () => {
    state.execute.mockResolvedValueOnce([{ acquired: false }]);
    expect(await recordPlay({ userId: 'user', trackKey: 'video+120' })).toBe(false);
    expect(state.execute).toHaveBeenCalledOnce();
  });
  it.each([0, 1])('keeps raw track keys and returns committed recording outcome %i', async (inserted) => {
    state.execute.mockResolvedValueOnce([{ acquired: true }]).mockResolvedValueOnce([{ inserted }]);
    expect(await recordPlay({ userId: '00000000-0000-4000-8000-000000000001', trackKey: 'video+120' })).toBe(inserted === 1);
    const dialect = new PgDialect();
    const lock = dialect.sqlToQuery(state.execute.mock.calls[0]![0]);
    const query = dialect.sqlToQuery(state.execute.mock.calls[1]![0]);
    expect(lock.sql).toContain('pg_try_advisory_xact_lock');
    expect(query.params).toContain(MAX_RECENT_PLAYS); expect(query.params).toContain(MAX_RECENT_PLAYS - 1);
    expect(query.params).toContain('video+120');
    expect(query.sql).toContain('UPDATE listening_event');
    expect(query.sql).toContain('NOT EXISTS (SELECT 1 FROM slot)');
    expect(query.sql).toContain('performance_id ='); expect(query.sql).toContain('song_id ='); expect(query.sql).toContain('track_key =');
    expect(query.sql).toContain(' < 60');
  });
  it('keeps playback working when the transaction fails', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    state.execute.mockRejectedValueOnce(new Error('connection lost'));
    expect(await recordPlay({ userId: 'user', trackKey: 'video+0' })).toBe(false);
    warning.mockRestore();
  });
});
