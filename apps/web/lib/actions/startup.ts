'use server';

import { AuthUnavailableError, loadSession } from '@/lib/auth/session';
import { viewerProfileOf, type ViewerProfile } from '@/lib/auth/viewer-profile';
import { listFavoriteChannelIds } from '@/lib/favorites/queries';
import { getUserMusicPreference, type MusicPreferenceRow } from '@/lib/music/queries';
import { ActionTimeoutError, withActionDeadline } from './action-deadline';

export type StartupState =
  | {
      ok: true;
      /** Null when the server sees no session: a normal answer, not a failure. */
      viewer: ViewerProfile | null;
      favoriteIds: string[];
      musicPreference: MusicPreferenceRow | null;
    }
  | {
      ok: false;
      /**
       * The server could not answer in time or Auth was unavailable. The client
       * keeps whatever it already painted and never treats this as anonymous.
       */
      reason: 'timeout' | 'auth-unavailable';
    };

/**
 * Everything the client chrome needs once the browser cookie says a visitor
 * is signed in: identity for the header and sidebar, the followed set for the
 * star buttons, the saved BGM preference for the player.
 *
 * One POST, one Auth round-trip, one profile read, then the two small reads in
 * sequence so a mount never holds more than one pool connection. The three
 * providers used to fire this as three concurrent actions, each repeating the
 * Auth call and the profile query; under a stall that pinned three of the five
 * per-instance connections for reads nobody was waiting for.
 *
 * Pages stay CDN-cacheable because none of this runs during render.
 *
 * Failure is a value. A thrown timeout would cost an HTTP 500, an error-level
 * Next.js log line and a Sentry candidate for containment working as designed.
 * Genuine errors still throw and keep their reporting path.
 */
export async function getStartupStateAction(): Promise<StartupState> {
  try {
    return await withActionDeadline('startup', async (deadline) => {
      const session = await loadSession({ deadline, authErrors: 'throw' });
      if (!session) return { ok: true, viewer: null, favoriteIds: [], musicPreference: null };
      const viewer = viewerProfileOf(session);
      const profile = session.profile;
      if (!profile) return { ok: true, viewer, favoriteIds: [], musicPreference: null };
      const favoriteIds = await deadline.phase('db:favorites', () => listFavoriteChannelIds(profile.id));
      const musicPreference = await deadline.phase('db:music-preference', () =>
        getUserMusicPreference(profile.id),
      );
      return { ok: true, viewer, favoriteIds, musicPreference };
    });
  } catch (err) {
    if (err instanceof ActionTimeoutError) return { ok: false, reason: 'timeout' };
    if (err instanceof AuthUnavailableError) return { ok: false, reason: 'auth-unavailable' };
    throw err;
  }
}
