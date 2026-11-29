import {
  channelPlatformLink,
  inArray,
  type Platform,
} from '@tsukimi/db';
import type { WorkerDb } from './db';

export type RoutableWebsubEvent = {
  id: string;
  platform: Platform;
  platformChannelId: string;
};

export type WebsubEventPartition<T extends RoutableWebsubEvent> = {
  streamOnly: T[];
  clipOnly: T[];
  shared: T[];
  orphaned: T[];
};

type WebsubOwnerLookup = { has(key: string): boolean };

export function websubChannelKey(platform: Platform, platformChannelId: string): string {
  return `${platform}\0${platformChannelId}`;
}

export function partitionWebsubEventsByOwner<T extends RoutableWebsubEvent>(
  events: readonly T[],
  streamChannels: WebsubOwnerLookup,
  clipChannels: WebsubOwnerLookup,
): WebsubEventPartition<T> {
  const streamOnly: T[] = [];
  const clipOnly: T[] = [];
  const shared: T[] = [];
  const orphaned: T[] = [];

  for (const event of events) {
    const key = websubChannelKey(event.platform, event.platformChannelId);
    const isStream = streamChannels.has(key);
    const isClip = clipChannels.has(key);

    if (isStream && isClip) shared.push(event);
    else if (isStream) streamOnly.push(event);
    else if (isClip) clipOnly.push(event);
    else orphaned.push(event);
  }

  return { streamOnly, clipOnly, shared, orphaned };
}

/**
 * Stream pushes can settle immediately after nudging the normal poller.
 * A shared stream+clip channel is different: the stream side is idempotent,
 * but the clip side must keep retrying until the pushed video reaches RSS.
 */
export function planStreamWebsubDrain<T extends RoutableWebsubEvent>(
  partition: WebsubEventPartition<T>,
): { nudge: T[]; settle: T[] } {
  return {
    nudge: [...partition.streamOnly, ...partition.shared],
    settle: [...partition.streamOnly, ...partition.orphaned],
  };
}

export function planClipWebsubDrain<T extends RoutableWebsubEvent>(
  partition: WebsubEventPartition<T>,
): { process: T[]; nudge: T[] } {
  return {
    process: [...partition.clipOnly, ...partition.shared],
    nudge: partition.shared,
  };
}

function platformChannelIds(events: readonly RoutableWebsubEvent[]): string[] {
  return [...new Set(events.map((event) => event.platformChannelId))];
}

export async function loadStreamWebsubChannelKeys(
  dbi: WorkerDb,
  events: readonly RoutableWebsubEvent[],
): Promise<Set<string>> {
  const ids = platformChannelIds(events);
  if (ids.length === 0) return new Set();

  const rows = await dbi
    .select({
      platform: channelPlatformLink.platform,
      platformChannelId: channelPlatformLink.platformChannelId,
    })
    .from(channelPlatformLink)
    .where(inArray(channelPlatformLink.platformChannelId, ids));

  return new Set(rows.map((row) => websubChannelKey(row.platform, row.platformChannelId)));
}
