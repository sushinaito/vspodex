import { revalidatePath } from 'next/cache';
import { invalidatePublicReads } from './public-read-cache';

/**
 * Revalidate a public route across every locale.
 *
 * Public pages live under `app/[locale]/`, so the path a visitor sees
 * (`/channels`) is not the path Next caches (`/zh-Hant/channels`, `/en/channels`,
 * …). A bare `revalidatePath('/channels')` therefore matches no route at all
 * and silently does nothing — no error, no warning, just a page that never
 * updates. Passing the route *pattern* with type `'page'` revalidates every
 * locale variant at once, which is what these call sites always meant.
 *
 * Account routes (`/settings`, `/favorites`, `/admin/*`) are NOT public and must
 * keep using `revalidatePath` directly: they live in the `(account)` route
 * group, which contributes nothing to the URL, so their literal paths are still
 * correct.
 *
 * @param path Public path as a visitor sees it, e.g. `/` or `/channels`. For a
 *   dynamic route pass the pattern, not a filled-in value — `/songs/[id]`, not
 *   `/songs/abc123`. Next matches patterns, and a filled value would miss.
 */
export function revalidatePublicPath(path: string): void {
  invalidatePublicReads();
  const suffix = path === '/' ? '' : path;
  revalidatePath(`/[locale]${suffix}`, 'page');
}
