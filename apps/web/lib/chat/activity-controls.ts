import { nfkc } from '@/lib/nfkc';
import type { ChatActivityEntry } from './activity-shared';

export type ChatActivitySortKey = 'recent' | 'messages' | 'name';

/**
 * Filter and reorder the compact rail already present in the browser.
 * `recent` deliberately preserves the server order: Postgres returns each
 * member by their latest cross-channel appearance, with inactive members
 * alphabetic at the end. No control change needs another rail request.
 */
export function filterAndSortChatActivity(
  entries: readonly ChatActivityEntry[],
  search: string,
  sort: ChatActivitySortKey,
  collator: Intl.Collator,
): ChatActivityEntry[] {
  const query = normalize(search.trim());
  const handleQuery = query.replace(/^@+/, '');
  const filtered = query
    ? entries.filter((entry) => (
        normalize(entry.displayName).includes(query)
        || (handleQuery !== '' && normalize(entry.slug).includes(handleQuery))
      ))
    : [...entries];

  if (sort === 'recent') return filtered;
  if (sort === 'messages') {
    return filtered.toSorted((a, b) => (
      b.messageCount - a.messageCount
      || b.streamCount - a.streamCount
      || collator.compare(a.displayName, b.displayName)
    ));
  }
  return filtered.toSorted((a, b) => collator.compare(a.displayName, b.displayName));
}

function normalize(value: string): string {
  return nfkc(value).toLocaleLowerCase();
}

/**
 * The deep-link path for the member selected on /channels/chat, from the
 * current one: keeps a locale prefix (`/en/channels/chat`) and swaps any
 * previously selected slug. Written with `history.replaceState`, never a
 * navigation, so selecting a member does not re-render the server shell.
 */
export function chatActivityPath(pathname: string, slug: string): string {
  const base = pathname.replace(/\/channels\/chat(?:\/[^/]*)?\/?$/, '');
  return `${base}/channels/chat/${encodeURIComponent(slug)}`;
}
