'use server';

/**
 * Fetches one followed channel's cross-stream chat log for the /favorites
 * activity pane. The page server-renders the first channel's log; picking a
 * different channel off the rail comes through here instead of shipping every
 * channel's log up front — a viewer with 24 follows would otherwise carry a
 * few thousand messages they may never open.
 */
import { isUserFavorited } from '@/lib/favorites/queries';
import {
  getFavoriteChatLog,
  type ChatActivityLog,
} from '@/lib/favorites/chat-activity-queries';
import { requireProfile } from './kernel';
import { isUuid } from '@/lib/utils';

export async function getChatLogAction(channelId: string): Promise<ChatActivityLog | null> {
  const profile = await requireProfile();
  // The id is interpolated into a ::uuid cast downstream; reject anything that
  // isn't one here rather than letting a malformed value reach Postgres.
  if (!isUuid(channelId)) throw new Error('Invalid channel.');

  // The chat itself is public (the watch page shows the same events), so this
  // gate is about scope rather than secrecy: the pane only ever asks for
  // channels on the viewer's own rail, and this keeps it that way.
  const follows = await isUserFavorited(profile.id, channelId);
  if (!follows) throw new Error('Not a followed channel.');

  return getFavoriteChatLog(channelId);
}
