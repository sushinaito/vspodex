import {getNativeWebStore} from '@/lib/db/native-web-context';
import {createD1EventParticipationReadStore} from './d1-participation-store';
import { createPostgresEventParticipationReadStore } from './postgres-participation-store';

export interface EventParticipationRow {
  eventSlug: string;
  eventTitle: string;
  totalChannels: number | string;
  channelSlug: string;
  channelDisplayName: string;
  channelAvatarUrl: string | null;
  platform: 'youtube' | 'twitch';
  platformVideoId: string;
  status: 'live' | 'scheduled' | 'ended';
}
export interface EventParticipationReadStore {
  rows(streamId: string): Promise<EventParticipationRow[]>;
}
/** PostgreSQL remains selected until full website cutover acceptance. */
export function getEventParticipationReadStore(): EventParticipationReadStore {
  return getNativeWebStore(createD1EventParticipationReadStore)??createPostgresEventParticipationReadStore();
}
