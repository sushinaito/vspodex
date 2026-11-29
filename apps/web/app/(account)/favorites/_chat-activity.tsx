'use client';

import { useCallback, useMemo } from 'react';
import { ChatActivity } from '@/components/chat-activity';
import { getChatLogAction } from '@/lib/actions/chat-activity';
import {
  serializeChatActivityLog,
  type ChatActivityEntry,
  type ChatActivityLogView,
} from '@/lib/chat/activity-shared';
import type { ChatActivityChannel } from '@/lib/favorites/chat-activity-queries';
import type { FavoriteRow } from '@/lib/favorites/queries';

interface Props {
  channels: ChatActivityChannel[];
  initialLog: ChatActivityLogView | null;
  favorites: FavoriteRow[];
}

/** Personalized rail wrapper; the rendering primitive is shared publicly. */
export function FavoriteChatActivity({ channels, initialLog, favorites }: Props) {
  const entries = useMemo(() => {
    const byChannel = new Map(favorites.map((favorite) => [favorite.channelId, favorite]));
    return channels.flatMap<ChatActivityEntry>((channel) => {
      const favorite = byChannel.get(channel.channelId);
      if (!favorite) return [];
      return [{
        channelId: channel.channelId,
        slug: favorite.channel.slug,
        displayName: favorite.channel.displayName,
        avatarUrl: favorite.channel.avatarUrl,
        messageCount: channel.messageCount,
        streamCount: channel.streamCount,
      }];
    });
  }, [channels, favorites]);

  const loadLog = useCallback(async (entry: ChatActivityEntry) => {
    const log = await getChatLogAction(entry.channelId);
    return log ? serializeChatActivityLog(log) : null;
  }, []);

  return (
    <ChatActivity
      entries={entries}
      initialLog={initialLog}
      loadLog={loadLog}
    />
  );
}
