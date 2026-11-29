/**
 * Shapes shared by the /category directory's server query and its client
 * wall. Kept free of Drizzle imports so `<CategoryWall>` (a client component)
 * can import the row type and `boxArtAt` without dragging the `postgres`
 * driver into the browser bundle — the same split that keeps
 * `categories.ts` apart from `queries.ts`.
 */

export type CategoryKind = 'game' | 'type';

export interface CategoryDirectoryChannel {
  id: string;
  slug: string;
  displayName: string;
  avatarUrl: string | null;
  accentColor: string | null;
}

export interface CategoryDirectoryRow {
  /** Unique across kinds: `game:<key>` or `type:<value>`. */
  key: string;
  /** What `categoryHref` takes — the game name, or the type's canonical value. */
  value: string;
  /** Display label: the game's most common spelling, or the type's Japanese label. */
  label: string;
  kind: CategoryKind;
  /** Live + archived streams the tile leads to. */
  streams: number;
  live: number;
  /** ISO timestamp of the most recent stream (end, else start), or null. */
  lastAt: string | null;
  /** Twitch box-art URL template (`{width}x{height}`), games only. */
  boxArtUrl: string | null;
  /** Up to four recent thumbnails, for the mosaic fallback. */
  thumbs: string[];
  /** Up to three channels live in this category right now. */
  liveChannels: CategoryDirectoryChannel[];
}

/** Fill Twitch's `{width}x{height}` template. Twitch's own sizes are 285×380 (1×) and 570×760 (2×). */
export function boxArtAt(template: string, width: number, height: number): string {
  return template.replace('{width}', String(width)).replace('{height}', String(height));
}
