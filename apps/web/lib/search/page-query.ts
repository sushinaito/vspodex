// `/search` is force-dynamic and unlimited, and each hit runs up to eight
// queries including two trigram similarity scans — bound the query length
// before passing it to SQL. Shared with the Workers entry, which must decide
// "is this a search?" exactly as the page does.
export const MAX_PAGE_QUERY_LENGTH = 100;

/**
 * The page's query: first value, trimmed, cut to 100 UTF-16 units. A cut that
 * splits a surrogate pair leaves a lone high surrogate, which fails URL
 * encoding later in the render; drop it.
 */
export function pageSearchQuery(value: string | undefined | null): string {
  const query = (value ?? '').trim().slice(0, MAX_PAGE_QUERY_LENGTH);
  const last = query.charCodeAt(query.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? query.slice(0, -1) : query;
}
