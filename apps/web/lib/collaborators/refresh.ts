import { z } from 'zod';
import type { StreamCollaboratorRow } from './types';
import type {
  LiveCollaboratorBrief,
  ExternalCollaboratorCandidate,
} from '@/lib/streams/multi-view-suggest';

export const COLLAB_REFRESH_MS = 60_000;
export const COLLAB_CACHE_MS = 120_000;
export const COLLAB_MAX_BYTES = 32_768;
export const COLLAB_MAX_CHIPS = 24;
export const COLLAB_MAX_CANDIDATES = 8;
export const COLLAB_DAILY_REQUESTS = 720;
const platform = z.enum(['youtube', 'twitch']);
const status = z.enum(['scheduled', 'live', 'ended']);
const id = z.string().uuid();
const text = z.string().max(512);
const stream = z.object({
  platform,
  platformVideoId: z.string().max(128),
  liveVerified: z.boolean().optional(),
  verifiedUntil: z.string().datetime().nullable().optional(),
  status,
});
const channel = z.object({
  id,
  slug: text,
  displayName: text,
  avatarUrl: text.nullable(),
});
const chip = z.object({
  rawName: text,
  reviewStatus: z.enum(['approved', 'pending', 'rejected']),
  channel: channel.nullable(),
  external: z
    .object({
      id,
      displayName: text,
      channelUrl: text.nullable(),
      platform: text.nullable(),
      avatarUrl: text.nullable(),
      activeStream: stream.nullable(),
      permanentPlatform: platform.nullable().optional(),
    })
    .nullable(),
  relatedStream: stream.nullable(),
});
const candidate = z.object({
  id,
  platform,
  platformVideoId: z.string().max(128),
  title: text,
  thumbnailUrl: text.nullable(),
  concurrentViewers: z.number().nullable(),
  channel: channel.extend({ platformHandle: text.nullable() }),
});
const base = {
  streamId: id,
  channelDisplayName: text,
  channelAvatarUrl: text.nullable(),
};
export const collabSnapshotSchema = z.object({
  streamId: id,
  status,
  isClassified: z.boolean(),
  chips: z.array(chip).max(COLLAB_MAX_CHIPS),
  live: z
    .array(
      z.discriminatedUnion('kind', [
        z.object({ ...base, kind: z.literal('roster'), candidate }),
        z.object({ ...base, kind: z.literal('external') }),
      ]),
    )
    .max(COLLAB_MAX_CANDIDATES),
  external: z
    .array(
      z.object({
        streamId: id,
        externalStreamerId: id.optional(),
        platform,
        platformVideoId: z.string().max(128),
        title: text,
        thumbnailUrl: text.nullable(),
        status,
        displayName: text,
        avatarUrl: text.nullable(),
        channelHandle: text.nullable(),
      }),
    )
    .max(COLLAB_MAX_CANDIDATES),
});
export interface CollabSnapshot {
  streamId: string;
  status: 'scheduled' | 'live' | 'ended';
  isClassified: boolean;
  chips: StreamCollaboratorRow[];
  live: LiveCollaboratorBrief[];
  external: ExternalCollaboratorCandidate[];
}

export function refreshedChips(
  initial: StreamCollaboratorRow[],
  snapshot: CollabSnapshot | null,
) {
  if (!snapshot) return initial;
  // Title/description inference is render-time only. Do not repeatedly fetch
  // descriptions or the global alias lookup just to discover persisted edits.
  const ids = new Set(snapshot.chips.map((c) => c.channel?.id));
  return snapshot.isClassified
    ? snapshot.chips
    : [
        ...snapshot.chips,
        ...initial.filter((c) => c.inferred && !ids.has(c.channel?.id)),
      ];
}
