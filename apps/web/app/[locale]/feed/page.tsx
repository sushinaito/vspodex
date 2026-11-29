import type { Metadata } from 'next';
import { readBranchParam, readGameParam } from '@/lib/streams/game-filters';
import { localeFromParams } from '@/lib/i18n-route';
import { HomeFeed } from '../_home-feed';

/**
 * Dynamic twin of the home feed, for FILTERED views only.
 *
 * The static `app/[locale]/page.tsx` cannot read `searchParams` — under
 * `force-static` they come back empty, which would silently blank the
 * branch/game filters instead of failing. So `middleware.ts` rewrites
 * `/?branch=…` / `/?game=…` here, where the filters render per-request
 * exactly as they always did. The visible URL never changes and stays
 * shareable; this path only appears if someone types it by hand, hence the
 * noindex.
 */
export const dynamic = 'force-dynamic';

// Same blast-radius cap the home feed carried when it was dynamic.
export const maxDuration = 20;

export const metadata: Metadata = {
  robots: { index: false, follow: true },
};

interface PageProps {
  params: Promise<{ locale: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function FilteredFeedPage({ params, searchParams }: PageProps) {
  const [locale, sp] = await Promise.all([localeFromParams(params), searchParams]);
  const branch = readBranchParam(sp.branch);
  const game = readGameParam(sp.game);
  return <HomeFeed locale={locale} branch={branch} game={game} />;
}
