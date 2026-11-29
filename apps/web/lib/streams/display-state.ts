/**
 * Card-level display state derived from raw stream fields. Distinct from
 * `stream.status` because the homepage Live rail surfaces two scheduled-but-
 * not-live sub-states ("starting-soon", "waiting") on top of the canonical
 * scheduled / live / ended trio. Mirrors the worker-side window in
 * @tsukimi/db ingest.ts so the rail composition and the poll-tier bump open
 * and close together.
 */

export type StreamDisplayState =
  | 'live'
  | 'starting-soon'
  | 'waiting'
  | 'scheduled'
  | 'ended';

const STARTING_SOON_LEAD_MS = 5 * 60 * 1000;
const WAITING_FOR_STREAMER_GRACE_MS = 90 * 60 * 1000;

export function deriveStreamDisplayState(
  stream: {
    status: 'live' | 'scheduled' | 'ended';
    scheduledStartAt: Date | string | null;
    actualStartAt: Date | string | null;
  },
  nowMs: number = Date.now(),
): StreamDisplayState {
  if (stream.status === 'live') return 'live';
  if (stream.status === 'ended') return 'ended';
  // status === 'scheduled' below
  const scheduled = stream.scheduledStartAt
    ? typeof stream.scheduledStartAt === 'string'
      ? new Date(stream.scheduledStartAt).getTime()
      : stream.scheduledStartAt.getTime()
    : null;
  if (scheduled == null) return 'scheduled';
  const deltaMs = scheduled - nowMs;
  if (deltaMs > STARTING_SOON_LEAD_MS) return 'scheduled';
  if (deltaMs >= 0) return 'starting-soon';
  if (deltaMs >= -WAITING_FOR_STREAMER_GRACE_MS) return 'waiting';
  return 'scheduled';
}

/**
 * The `/streams` status tab matching a card's state — where a card's game
 * chip should land. `null` is the default (Past) tab.
 */
export function streamsTabFor(state: StreamDisplayState): 'live' | 'upcoming' | null {
  if (state === 'live') return 'live';
  if (state === 'ended') return null;
  return 'upcoming';
}
