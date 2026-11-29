import { sql, type SQL } from 'drizzle-orm';
import type { PlatformStream } from '@tsukimi/platform';
import type { StreamStatus } from './schema';

export function youtubeEvidence(value: Pick<PlatformStream, 'actualStartAt' | 'actualEndAt'>): 0 | 1 | 2 {
  const start = value.actualStartAt?.getTime();
  const end = value.actualEndAt?.getTime();
  if (start == null || !Number.isFinite(start)) return 0;
  if (end == null) return 1;
  return Number.isFinite(end) && end >= start ? 2 : 0;
}

export interface YouTubeStoredSnapshot {
  id: string;
  platformVideoId: string;
  status: StreamStatus;
  isHidden: boolean;
  hiddenReason: string | null;
  evidence: number;
  visibleDiff: boolean;
  retained: [string | null, string | null, boolean] | null;
  rejectedLive: [string, number | null] | null;
}
export type SnapshotExecutor = { execute(query: SQL): Promise<any[]> };

/** Called inside the write transaction. One compact, locking read, no stored text. */
export async function readYouTubeSnapshotState(dbi: SnapshotExecutor, streams: PlatformStream[], channelId: string): Promise<{ active: boolean; rows: YouTubeStoredSnapshot[] }> {
  const input = streams.map(s => [s.platformVideoId, s.title, s.scheduledStartAt?.toISOString() ?? null,
    s.gameNameRaw, youtubeEvidence(s), s.actualStartAt?.toISOString() ?? null,
    s.actualEndAt?.toISOString() ?? null, s.hasArchive, s.status, s.concurrentViewers]);
  const result = await dbi.execute(sql`SELECT youtube_snapshot_state_v2(${JSON.stringify(input)}::jsonb,${channelId}::uuid) AS state`);
  // postgres.js returns an array; the isolated PGlite profile test returns rows.
  const rows = Array.isArray(result) ? result : (result as { rows: any[] }).rows;
  const state = rows[0]?.state;
  if (!state || typeof state.active !== 'boolean' || !Array.isArray(state.rows)) throw new Error('Missing YouTube lifecycle state');
  return {
    active: state.active as boolean,
    rows: state.rows.map((r: any[]) => {
      const input = streams[r[1]];
      if (!input || ![0,1,2].includes(r[2]) || !Number.isInteger(r[3])) throw new Error('Invalid YouTube lifecycle row');
      return { id: r[0], platformVideoId: input.platformVideoId,
        status: (['scheduled','live','ended'] as const)[r[2]]!,
        isHidden: Boolean(r[3] & 4), hiddenReason: r[5] ?? null,
        evidence: r[3] & 3, visibleDiff: r[4], retained: r[6] ?? null, rejectedLive: r[7] ?? null,
      };
    }),
  };
}

/** Positive evidence is monotonic; metadata still follows the existing full snapshot. */
export function mergeYouTubeLifecycle(next: PlatformStream, previous?: YouTubeStoredSnapshot): PlatformStream & { youtubeEvidence: number } {
  const incoming = youtubeEvidence(next);
  const evidence = Math.max(previous?.evidence ?? 0, incoming);
  if (previous?.retained) {
    const [start, end, archive] = previous.retained;
    return { ...next, status: previous.status, actualStartAt: start ? new Date(start) : null,
      actualEndAt: end ? new Date(end) : null, hasArchive: archive || next.hasArchive, youtubeEvidence: evidence };
  }
  if (incoming > 0) return { ...next, status: incoming === 2 ? 'ended' : 'live',
    actualEndAt: incoming === 2 ? next.actualEndAt : null, youtubeEvidence: evidence };
  return { ...next, status: previous?.status ?? 'scheduled', actualStartAt: null, actualEndAt: null, youtubeEvidence: evidence };
}
