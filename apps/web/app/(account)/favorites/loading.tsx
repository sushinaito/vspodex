import { ConsolePageSkeleton } from '@/components/console/page-skeleton';

/**
 * Suspense fallback for this force-dynamic, per-user route: without one the
 * previous page froze in place while the server render ran. Deliberately a
 * per-route file rather than one at the `(account)` group (or under
 * `playlist/`): a boundary above `/playlist/shared/[token]` would also wrap
 * that page, whose `notFound()` must still produce a real 404 status — once
 * a loading shell has been flushed, Next can only render the not-found UI
 * under a 200.
 */
export default function Loading() {
  return <ConsolePageSkeleton />;
}
