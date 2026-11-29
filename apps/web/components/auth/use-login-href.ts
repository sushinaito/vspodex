'use client';

import type { MouseEvent } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { loginHref } from '@/lib/auth/login-href';

/**
 * Props for a chrome "Log in" link that returns the viewer to the page they
 * were on.
 *
 * The rendered href carries the path only. The query string and fragment are read from
 * `window.location` at click time instead of through `useSearchParams`, which
 * would bail every statically rendered page mounting the chrome out to client
 * rendering. Modified clicks (new tab) keep the path-only href.
 */
export function useLoginHref() {
  const pathname = usePathname();
  const router = useRouter();
  const href = loginHref(pathname ?? '/');

  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const full = loginHref(window.location.pathname, window.location.search, window.location.hash);
    if (full === href) return;
    event.preventDefault();
    router.push(full);
  };

  return { href, onClick };
}
