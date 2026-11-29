import { beforeEach, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
const state = vi.hoisted(() => ({ getDb: vi.fn(), execute: vi.fn(), skip: vi.fn() }));
vi.mock('@tsukimi/db', async (original) => ({ ...await original<object>(), getDb: state.getDb }));
vi.mock('@/lib/db/build-time', () => ({ skipBuildTimeQuery: state.skip }));
import { getStreamPreviewThumbnail } from './queries';
beforeEach(() => {
  vi.clearAllMocks();
  state.getDb.mockReturnValue({ execute: state.execute });
  state.skip.mockReturnValue(false);
});
it('returns only the selected URL with roster priority, visibility and external expiry gates', async () => {
  state.execute.mockResolvedValue([{ thumbnailUrl: 'https://example.test/thumb.jpg' }]);
  expect(await getStreamPreviewThumbnail('youtube', 'abc')).toBe('https://example.test/thumb.jpg');
  const { sql, params } = new PgDialect().sqlToQuery(state.execute.mock.calls[0]![0]);
  expect(sql).toContain('s.is_hidden = false');
  expect(sql).toContain("c.review_status = 'approved'");
  expect(sql).toContain('c.is_active = true');
  expect(sql).toContain("LIKE 'schedule:%'");
  expect(sql).toContain("x.review_status = 'approved'");
  expect(sql).toContain('es.expires_at > now()');
  expect(sql).toContain('ORDER BY candidates.priority');
  expect(sql).toContain('LIMIT 1');
  expect(sql).not.toContain('description');
  expect(sql).toContain('clip_video');
  expect(sql).toContain('clip_channel');
  expect(params).toEqual(['youtube', 'abc', 'youtube', 'abc', 'youtube', 'abc', 'visible', 'approved']);
  expect(state.execute).toHaveBeenCalledTimes(1);
});
it('keeps null thumbnails and missing rows as branded fallbacks', async () => {
  state.execute.mockResolvedValueOnce([{ thumbnailUrl: null }]).mockResolvedValueOnce([]);
  expect(await getStreamPreviewThumbnail('youtube', 'abc')).toBeNull();
  expect(await getStreamPreviewThumbnail('youtube', 'missing')).toBeNull();
});
it('never accesses the database in a placeholder build', async () => {
  state.skip.mockReturnValue(true);
  expect(await getStreamPreviewThumbnail('youtube', 'abc')).toBeNull();
  expect(state.getDb).not.toHaveBeenCalled();
});
