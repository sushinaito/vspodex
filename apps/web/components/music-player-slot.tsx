'use client';

import { useViewer } from '@/components/auth/viewer-provider';
import { MusicPlayer } from '@/components/music-player';

/**
 * Root PersistentChrome owns the host. Resolving preferences does not swap
 * its component type; a real account change resets ownership via the key,
 * while merely resolving the saved preference does not destroy/recreate an
 * already-engaged YouTube iframe.
 *
 * The preference arrives with the rest of the startup state from
 * `ViewerProvider`. Until it does — and whenever that read degrades — the
 * player keeps running on local state, exactly as for an anonymous visitor.
 */
export function MusicPlayerSlot() {
  const { supabaseUserId, musicPreference } = useViewer();
  return <MusicPlayer key={supabaseUserId ?? 'anonymous'} preference={supabaseUserId ? musicPreference : null} />;
}
