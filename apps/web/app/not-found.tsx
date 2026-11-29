import type { Metadata } from 'next';
import { RootNotFound } from '@/components/root-not-found';
import { SITE_NAME } from '@/lib/site-meta';

/**
 * Root 404: what an unmatched URL renders, and where the `[locale]` layout's
 * `notFound()` for a bogus locale segment lands (a layout's own throw skips
 * its segment's boundary). Without this file Next served its bare English
 * 404 with no site chrome at all.
 *
 * Kept free of request-time reads so `/_not-found` stays prerendered — see
 * components/root-not-found.tsx for how the chrome and locale get in.
 *
 * Title: Next applies this only on the unmatched-URL path; when the
 * `[locale]` layout throws for a bogus locale, that layout's own
 * generateMetadata answers instead — see the matching branch there.
 * `absolute` because no layout template is in play on this route (and a
 * root-level template would stack onto the child layouts' defaults).
 */
export const metadata: Metadata = {
  title: { absolute: `404 ｜ ${SITE_NAME}` },
};

export default function NotFound() {
  return <RootNotFound />;
}
