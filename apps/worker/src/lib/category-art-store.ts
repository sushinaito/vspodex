export interface CategoryArtCandidate {
  key: string;
  label: string;
  n: number;
}
export interface CategoryArtRow {
  key: string;
  twitchGameId: string | null;
  matchedName: string | null;
  boxArtUrl: string | null;
  source: 'twitch-exact' | 'twitch-search' | 'none';
}
/** Explicit dependency for the existing daily job; no scheduler or provider. */
export interface CategoryArtStore {
  readonly storage: 'd1';
  candidates(limit: number, missRecheckDays: number, signal: AbortSignal): Promise<CategoryArtCandidate[]>;
  write(rows: CategoryArtRow[], signal: AbortSignal): Promise<void>;
}
