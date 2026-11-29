'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { useViewer } from '@/components/auth/viewer-provider';
import { useI18n } from '@/components/i18n-provider';
import { useLoginHref } from '@/components/auth/use-login-href';
import { SidebarAccountView, accountViewUser } from '@/components/console/sidebar-account';
import { toPublicPathname } from '@/lib/public-path';

/**
 * Theme toggle + login button, or the account menu, resolved on the client.
 * Signed in, the menu (the Console rail's, opening downward) carries admin,
 * settings, theme and sign-out, so the header holds a single avatar button.
 *
 * This was a server component behind `<Suspense>`. That reads as a streamed
 * hole, but without Cache Components a Suspense boundary is not a prerender
 * boundary — the `getSession()` inside it forced the whole route dynamic. Since
 * the header is mounted by the chrome on every page, that one read is what kept
 * the entire site on `cache-control: no-store`.
 *
 * The visible sequence is unchanged: a reserved-width placeholder first, then
 * the resolved slot. It just resolves after hydration now rather than during
 * the server stream, which is the price of the page being shared from the edge.
 * Layout does not shift either way, because the placeholder reserves the box.
 */
export function HeaderUserSlot({ themeToggle }: { themeToggle?: ReactNode }) {
  const { supabaseUserId, profile, profileReady } = useViewer();
  const { t } = useI18n();
  const pathname = usePathname();
  const login = useLoginHref();

  // Hold the reserved box until we know. Rendering the login button here would
  // flash "Log in" at every signed-in visitor on every page load.
  if (!profileReady) return <HeaderUserSlotPlaceholder />;

  // A signed-in cookie whose profile read degraded still gets an account
  // menu (settings + sign-out), never a "Log in" button.
  const user = accountViewUser(profile, supabaseUserId !== null, t('auth.account'));
  if (user) return <SidebarAccountView user={user} variant="header" />;

  const onLoginRoute = toPublicPathname(pathname) === '/login';

  return (
    <>
      {themeToggle}
      {/* /login is per-request — never viewport-prefetch it from chrome, and
          omit the redundant CTA when the visitor is already on /login. */}
      {!onLoginRoute && (
        <Link href={login.href} onClick={login.onClick} prefetch={false} className="ts-button-primary">
          {t('auth.login')}
        </Link>
      )}
    </>
  );
}

function HeaderUserSlotPlaceholder() {
  // Reserve the slot so the layout doesn't shift when the resolved
  // user/login UI appears.
  return <span className="ts-header-userslot-placeholder" aria-hidden />;
}
