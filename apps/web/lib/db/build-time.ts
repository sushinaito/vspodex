import { currentNativeWebContext } from './native-web-context';

/**
 * Should a query skip the database and return its empty fallback?
 *
 * This used to be a bare `process.env.NEXT_PHASE === 'phase-production-build'`
 * at ~20 call sites, which skipped the database on EVERY production build. That
 * kept CI green — `.github/workflows/ci.yml` builds with
 * `DATABASE_URL: postgresql://placeholder`, and a real query there dies with
 * `getaddrinfo EAI_AGAIN placeholder` — but it also meant the pages Vercel
 * prerenders shipped EMPTY. Measured 2026-08-21 on a real-database build:
 * `zh-Hant/channels.html` rendered "0 個頻道" and the home page carried no
 * stream titles at all. Under ISR that empty HTML is the initial cache entry,
 * so the first visitor per route after each deploy was served it (`x-nextjs-cache:
 * STALE`) while regeneration ran in the background — an empty home feed, which
 * is worse than a stale one.
 *
 * The distinction that actually matters is not "is this a build?" but "can this
 * build reach a database?". CI cannot, and says so in the URL. Vercel builds
 * carry the project's real `DATABASE_URL`, so they bake real content and no
 * visitor is ever served the empty version.
 *
 * Both uncertain cases degrade to the old behaviour rather than breaking a
 * deploy: an unset URL and a placeholder URL both skip the query.
 */
export function skipBuildTimeQuery(): boolean {
  if (currentNativeWebContext()) return false;
  if (process.env.NEXT_PHASE !== 'phase-production-build') return false;
  const url = process.env.DATABASE_URL ?? '';
  return url === '' || url.includes('placeholder');
}
