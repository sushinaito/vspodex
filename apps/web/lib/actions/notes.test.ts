import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ session: vi.fn(), consume: vi.fn(), getDb: vi.fn(), execute: vi.fn(),
  deleteWhere: vi.fn(), revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.session }));
vi.mock('@/lib/security/rate-limit', () => ({ consume: mocks.consume }));
vi.mock('@tsukimi/db', async (original) => ({ ...await original<object>(), getDb: mocks.getDb }));
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath, revalidateTag: mocks.revalidateTag }));
import { createNoteAction, deleteNoteAction } from './notes';
import { noteAdmissionLimits, NOTE_RESERVED_BYTES } from '@/lib/notes/admission';

const userId = '00000000-0000-4000-8000-000000000001';
const streamId = '00000000-0000-4000-8000-000000000002';
const noteId = '00000000-0000-4000-8000-000000000003';
const input = { streamId, body: '  My note  ', positionSeconds: 12.9 };
const createdAt = '2026-09-08T00:00:00.000Z';
beforeEach(() => {
  vi.resetAllMocks(); vi.unstubAllEnvs();
  mocks.session.mockResolvedValue({ profile: { id: userId } });
  mocks.consume.mockReturnValue({ allowed: true });
  mocks.execute.mockResolvedValueOnce([{ acquired: true }]).mockResolvedValueOnce([
    { outcome: 'ok', id: noteId, body: 'My note', position_seconds: 12, created_at: createdAt },
  ]);
  mocks.getDb.mockReturnValue({
    transaction: (fn: (tx: unknown) => unknown) => fn({ execute: mocks.execute }),
    delete: () => ({ where: mocks.deleteWhere }),
  });
});
afterEach(() => {
  expect(mocks.revalidatePath).not.toHaveBeenCalled();
  expect(mocks.revalidateTag).not.toHaveBeenCalled();
  vi.unstubAllEnvs();
});

describe('bounded note actions', () => {
  it.each([null, { profile: null }])('rejects a missing profile before DB work: %j', async (session) => {
    mocks.session.mockResolvedValue(session);
    await expect(createNoteAction(input)).rejects.toThrow('Not signed in.');
    await expect(deleteNoteAction(noteId)).rejects.toThrow('Not signed in.');
    expect(mocks.getDb).not.toHaveBeenCalled(); expect(mocks.consume).not.toHaveBeenCalled();
  });
  it.each([{ streamId: 'bad' }, { body: '   ' }, { body: 'x'.repeat(2001) },
    { positionSeconds: -1 }, { positionSeconds: NaN }, { positionSeconds: Infinity }, { positionSeconds: 2147483648 }])
  ('rejects invalid input before allocation: %j', async (invalid) => {
    await expect(createNoteAction({ ...input, ...invalid })).rejects.toThrow();
    expect(mocks.consume).not.toHaveBeenCalled(); expect(mocks.getDb).not.toHaveBeenCalled();
  });
  it('enforces thirty attempts per minute before the database', async () => {
    mocks.consume.mockReturnValue({ allowed: false });
    await expect(createNoteAction(input)).rejects.toThrow('actionError.rateLimited');
    expect(mocks.consume).toHaveBeenCalledWith(`note:${userId}`, 30, 60_000);
    expect(mocks.getDb).not.toHaveBeenCalled();
  });
  it('saves normalized input for the authenticated owner after a separate lock statement', async () => {
    expect(await createNoteAction(input)).toEqual({ id: noteId, body: 'My note', positionSeconds: 12, createdAt });
    expect(mocks.execute).toHaveBeenCalledTimes(2);
    const dialect = new PgDialect();
    expect(dialect.sqlToQuery(mocks.execute.mock.calls[0]![0]).sql).toContain('pg_try_advisory_xact_lock');
    const query = dialect.sqlToQuery(mocks.execute.mock.calls[1]![0]);
    expect(query.params).toEqual(expect.arrayContaining([userId, streamId, 'My note', 12, 1_000, 50_000, 500, NOTE_RESERVED_BYTES]));
    expect(query.sql).not.toContain('pg_try_advisory_xact_lock');
    expect(query.sql).toContain("interval '60 seconds'");
  });
  it('refuses a held global lock without scanning or mutating', async () => {
    mocks.execute.mockReset().mockResolvedValueOnce([{ acquired: false }]);
    await expect(createNoteAction(input)).resolves.toMatchObject({ error: expect.stringContaining('busy'), reason: 'busy' });
    expect(mocks.execute).toHaveBeenCalledOnce();
  });
  it.each([['missing', 'Stream not found'], ['scheduled', '直播尚未開始'], ['account', '帳號筆記上限'],
    ['stream', '此影片筆記上限'], ['site', '暫時已滿'], ['capacity', '暫時不足']])
  ('reports %s admission refusal without discarding text', async (outcome, message) => {
    mocks.execute.mockReset().mockResolvedValueOnce([{ acquired: true }]).mockResolvedValueOnce([{ outcome }]);
    await expect(createNoteAction(input)).resolves.toMatchObject({ error: expect.stringContaining(message), reason: outcome });
    expect(input.body).toBe('  My note  ');
  });
  it('fails closed when the singleton is missing', async () => {
    mocks.execute.mockReset().mockResolvedValueOnce([{ acquired: true }]).mockResolvedValueOnce([]);
    await expect(createNoteAction(input)).resolves.toMatchObject({ error: expect.stringContaining('unavailable'), reason: 'unavailable' });
  });
  it.each(['0', '-1', 'NaN', '100001', '3.5'])('rejects unsafe site configuration %s', (value) => {
    vi.stubEnv('NOTE_MAX_SITE', value);
    expect(() => noteAdmissionLimits()).toThrow('configuration');
  });
  it('retains finite configuration and current free-capacity guard defaults', () => {
    expect(noteAdmissionLimits()).toEqual({ account: 1000, site: 50000, stream: 500, databaseBytes: 460000000 });
    vi.stubEnv('NOTE_MAX_PER_ACCOUNT', '2000'); vi.stubEnv('NOTE_DATABASE_CEILING_BYTES', '1000000000');
    expect(noteAdmissionLimits()).toMatchObject({ account: 2000, databaseBytes: 1000000000 });
  });
  it('scopes deletion to both note ID and authenticated owner', async () => {
    await deleteNoteAction(noteId);
    const query = new PgDialect().sqlToQuery(mocks.deleteWhere.mock.calls[0]![0] as SQL);
    expect(query.params).toEqual([noteId, userId]);
    expect(query.sql).toContain('"stream_note"."user_id"');
    expect(mocks.execute).not.toHaveBeenCalled();
  });
});
