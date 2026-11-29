'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useRef } from 'react';
import type { ComponentProps } from 'react';

type LinkProps = ComponentProps<typeof Link>;
const PREFETCH_DELAY_MS = 140;
const prefetched = new Set<string>();

/**
 * Drop-in `<Link>` replacement that warms the router cache on hover/focus
 * instead of on viewport intersection. Pairs with `prefetch={false}` so
 * scrolling a long feed stays free, and by click time the destination's RSC
 * payload is already in flight.
 *
 * Prefetch is intentionally delayed and cancelable. Moving the cursor across a
 * dense feed can briefly enter dozens of cards; prefetching every transient
 * hover sends a burst of RSC requests for dynamic routes.
 *
 * Skipped entirely in development: `router.prefetch` issues real RSC requests
 * even in dev (unlike viewport-based `<Link prefetch>`, which is a no-op in
 * dev). With dozens of cards and a small Postgres pool, rapid hovers can
 * saturate the dev server and freeze the browser. Production-only is the
 * right scope — this is purely a perf optimization for end users.
 *
 * Usage from server components is fine — this component is a client island
 * and `useRouter` lives here, not on the parent.
 */
export function HoverableLink({
  href,
  onMouseEnter,
  onMouseLeave,
  onFocus,
  onBlur,
  ...rest
}: LinkProps) {
  const router = useRouter();
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const target =
    typeof href === 'string' && process.env.NODE_ENV === 'production' ? href : null;

  const cancelPrefetch = () => {
    if (!timerRef.current) return;
    clearTimeout(timerRef.current);
    timerRef.current = null;
  };

  const queuePrefetch = () => {
    if (!target || prefetched.has(target) || timerRef.current) return;
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      if (prefetched.has(target)) return;
      prefetched.add(target);
      router.prefetch(target);
    }, PREFETCH_DELAY_MS);
  };

  return (
    <Link
      {...rest}
      href={href}
      onMouseEnter={(event) => {
        queuePrefetch();
        onMouseEnter?.(event);
      }}
      onMouseLeave={(event) => {
        cancelPrefetch();
        onMouseLeave?.(event);
      }}
      onFocus={(event) => {
        queuePrefetch();
        onFocus?.(event);
      }}
      onBlur={(event) => {
        cancelPrefetch();
        onBlur?.(event);
      }}
    />
  );
}
