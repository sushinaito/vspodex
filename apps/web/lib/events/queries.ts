/**
 * Read-side query for stream_event participation: the neutral "also live in
 * this event" badge the watch page shows for large events (tournaments,
 * shared servers) whose co-participants are deliberately excluded from the
 * "feat." collaborator chips.
 */
// Co-broadcast window shared with the collaborator-chip queries — one
// tunable so event participation and chip partner links cannot disagree.
import { readPublicData } from '@/lib/cache/public-read-cache';
import { getEventParticipationReadStore } from '@/lib/events/participation-store';

interface EventParticipant {
  channelSlug: string;
  channelDisplayName: string;
  channelAvatarUrl: string | null;
  platform: 'youtube' | 'twitch';
  platformVideoId: string;
  status: 'live' | 'scheduled' | 'ended';
}

interface StreamEventParticipation {
  eventSlug: string;
  eventTitle: string;
  /** Distinct participant channels across the whole event. */
  totalChannels: number;
  /** Concurrent (±6h) co-participants, live first, one row per channel. */
  participants: EventParticipant[];
}

/**
 * Co-participation affordance for the watch page. Returns non-null ONLY when
 * this stream belongs to a LARGE event (> COLLAB_EVENT_MAX_CHANNELS distinct
 * channels) — a tournament or shared server where co-members are NOT
 * necessarily collaborators (they may be on opposing teams). Those events are
 * deliberately excluded from the "feat." collaborator chips
 * (getStreamCollaborators Source B) and surfaced here instead, as a neutral
 * "also live in this event" badge that makes no teammate claim.
 *
 * A stream belongs to at most one event (stream_event_stream PK), so a stream
 * is either chip-eligible (small event) or badge-eligible (large event),
 * never both — the two surfaces can't double-count.
 */
export async function getStreamEventParticipation(
  streamId: string,
): Promise<StreamEventParticipation | null> {
  return readPublicData('event-participation', [streamId], () => fetchStreamEventParticipation(streamId));
}

async function fetchStreamEventParticipation(streamId: string): Promise<StreamEventParticipation | null> {
  const rows = await getEventParticipationReadStore().rows(streamId);

  if (rows.length === 0) return null;
  const first = rows[0]!;
  // Live participants first for display; cap so a 30-POV event doesn't run off
  // the row (the badge links out to the full event page for the rest).
  const participants: EventParticipant[] = rows
    .map((r) => ({
      channelSlug: r.channelSlug,
      channelDisplayName: r.channelDisplayName,
      channelAvatarUrl: r.channelAvatarUrl,
      platform: r.platform,
      platformVideoId: r.platformVideoId,
      status: r.status,
    }))
    .sort((a, b) => (a.status === 'live' ? 0 : 1) - (b.status === 'live' ? 0 : 1))
    .slice(0, 30);

  return {
    eventSlug: first.eventSlug,
    eventTitle: first.eventTitle,
    totalChannels: Number(first.totalChannels),
    participants,
  };
}
