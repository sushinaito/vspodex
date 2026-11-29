/**
 * `upsertExternalStreamer` must route a URL that names a known identity's
 * OTHER platform (its secondary slot) to that row instead of inserting a
 * duplicate identity. Only the driver is stubbed; the SQL text is real.
 */
import { describe, expect, it, vi } from 'vitest';
import type { WorkerDb } from '../db';
import { upsertExternalStreamer } from './external';

function executedSql(execute: ReturnType<typeof vi.fn>): string[] {
  const flatten = (chunk: unknown): string => {
    if (!chunk || typeof chunk !== 'object') return '';
    if ('queryChunks' in chunk) {
      return (chunk as { queryChunks: unknown[] }).queryChunks.map(flatten).join('');
    }
    if ('value' in chunk) {
      const v = (chunk as { value: unknown }).value;
      return Array.isArray(v) ? v.join('') : '';
    }
    return '';
  };
  return execute.mock.calls.map((call) => flatten(call[0]));
}

const k4senYouTube = {
  rawName: 'k4sen_yt',
  platform: 'youtube' as const,
  platformHandle: 'k4sen_yt',
  platformChannelId: null,
  channelUrl: 'https://www.youtube.com/@k4sen_yt',
};

describe('upsertExternalStreamer', () => {
  it('returns the identity whose secondary slot is the extracted account, without inserting', async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce([{ id: 'k4sen-twitch', first_seen_stream_id: 'first' }])
      .mockResolvedValueOnce([]);
    const tx = { execute } as unknown as WorkerDb;

    const out = await upsertExternalStreamer(tx, k4senYouTube, 'host-1');

    expect(out).toEqual({ id: 'k4sen-twitch', firstSeenStreamId: 'first' });
    const sqls = executedSql(execute);
    expect(sqls[0]).toContain('lower(secondary_handle) = lower(');
    expect(sqls.some((s) => s.includes('INSERT INTO external_streamer'))).toBe(false);
  });

  it('falls through to the primary-slot upsert when no secondary slot matches', async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'new-row', first_seen_stream_id: 'host-1' }]);
    const tx = { execute } as unknown as WorkerDb;

    const out = await upsertExternalStreamer(tx, k4senYouTube, 'host-1');

    expect(out).toEqual({ id: 'new-row', firstSeenStreamId: 'host-1' });
    const sqls = executedSql(execute);
    expect(sqls[1]).toContain('ON CONFLICT (lower(platform_handle))');
  });
});
