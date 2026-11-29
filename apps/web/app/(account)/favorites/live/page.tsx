import { permanentRedirect } from 'next/navigation';

/**
 * Retired orphan route. `/favorites` already renders the unified Following
 * dashboard inside `ConsolePageShell`; preserve old bookmarks with a 308
 * redirect without touching session, locale, or database.
 */
export default function FavoritesLivePage() {
  permanentRedirect('/favorites');
}
