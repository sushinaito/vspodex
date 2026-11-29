import { describe, expect, it } from 'vitest';
import {
  planClipWebsubDrain,
  planStreamWebsubDrain,
  partitionWebsubEventsByOwner,
  websubChannelKey,
} from './websub-routing';

const streamEvent = {
  id: 'stream-event',
  platform: 'youtube' as const,
  platformChannelId: 'UC-stream',
};

const clipEvent = {
  id: 'clip-event',
  platform: 'youtube' as const,
  platformChannelId: 'UC-clip',
};

describe('partitionWebsubEventsByOwner', () => {
  it('keeps a clip-only push out of the stream drain', () => {
    const clipChannels = new Set([
      websubChannelKey(clipEvent.platform, clipEvent.platformChannelId),
    ]);

    expect(
      partitionWebsubEventsByOwner([streamEvent, clipEvent], new Set(), clipChannels),
    ).toEqual({
      streamOnly: [],
      clipOnly: [clipEvent],
      shared: [],
      orphaned: [streamEvent],
    });
  });

  it('nudges shared channels without settling the event before clip ingest', () => {
    const sharedEvent = {
      id: 'shared-event',
      platform: 'youtube' as const,
      platformChannelId: 'UC-shared',
    };
    const orphanedEvent = {
      id: 'orphaned-event',
      platform: 'youtube' as const,
      platformChannelId: 'UC-orphaned',
    };
    const streamChannels = new Set([
      websubChannelKey(streamEvent.platform, streamEvent.platformChannelId),
      websubChannelKey(sharedEvent.platform, sharedEvent.platformChannelId),
    ]);
    const clipChannels = new Set([
      websubChannelKey(clipEvent.platform, clipEvent.platformChannelId),
      websubChannelKey(sharedEvent.platform, sharedEvent.platformChannelId),
    ]);
    const partition = partitionWebsubEventsByOwner(
      [streamEvent, clipEvent, sharedEvent, orphanedEvent],
      streamChannels,
      clipChannels,
    );

    expect(planStreamWebsubDrain(partition)).toEqual({
      nudge: [streamEvent, sharedEvent],
      settle: [streamEvent, orphanedEvent],
    });

    expect(planClipWebsubDrain(partition)).toEqual({
      process: [clipEvent, sharedEvent],
      nudge: [sharedEvent],
    });
  });
});
