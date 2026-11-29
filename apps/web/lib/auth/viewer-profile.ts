import type { AuthSession } from './session';

/**
 * The bits of the signed-in viewer the page chrome actually paints.
 *
 * Deliberately not the whole `AuthSession`. The chrome needs a name, an avatar
 * and whether to show the admin link; shipping the email, oshi channel, notice
 * acknowledgements and role list to the browser would be handing out more than
 * the UI consumes. `displayName` is resolved server-side precisely so the email
 * fallback never has to cross the wire.
 */
export interface ViewerProfile {
  profileId: string | null;
  displayName: string;
  avatarUrl: string | null;
  isAdmin: boolean;
}

export function viewerProfileOf(session: AuthSession): ViewerProfile {
  return {
    profileId: session.profile?.id ?? null,
    displayName: session.profile?.displayName ?? session.email ?? '?',
    avatarUrl: session.profile?.avatarUrl ?? null,
    isAdmin: session.roles.includes('admin'),
  };
}
