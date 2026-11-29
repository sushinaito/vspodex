'use client';

import { useViewer } from '@/components/auth/viewer-provider';

/**
 * Renders `children` only for admins, decided on the client.
 *
 * This exists so a page carrying an admin affordance — an edit link, a review
 * shortcut — does not have to call `getSession()` during render. That call
 * forces the route dynamic, which costs the page its CDN cache for every
 * visitor in order to show a link to a handful of people.
 *
 * It is a convenience, not a security boundary. Everything it wraps must be
 * safe for anyone to see in the page source, and the destination must do its
 * own authorization — `app/(account)/admin/layout.tsx` already does. Never put
 * secret data inside it.
 */
export function AdminOnly({ children }: { children: React.ReactNode }) {
  const { profile } = useViewer();
  if (!profile?.isAdmin) return null;
  return <>{children}</>;
}
