/** Dependency-free so the Workers entry can classify /search like the page does. */
export type SearchTab =
  | 'all'
  | 'channels'
  | 'streams'
  | 'archive'
  | 'songs'
  | 'clips'
  | 'clippers';

export const SEARCH_TABS: readonly SearchTab[] = [
  'all',
  'channels',
  'streams',
  'archive',
  'songs',
  'clips',
  'clippers',
];

export function isSearchTab(v: string | null | undefined): v is SearchTab {
  return typeof v === 'string' && (SEARCH_TABS as readonly string[]).includes(v);
}
