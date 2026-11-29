/**
 * Shared multi-view constants + the `?mv=` deep-link codec.
 *
 * Lives in lib/ (not under the watch route) because both ends of the
 * home-page "watch together" flow need it: the event picker on the home
 * feed encodes a selection into the URL, and the watch page decodes it to
 * pre-activate the grid. The watch route's `_multi-view/model.ts` re-uses
 * `SECONDARY_LIMIT` from here so the two surfaces can never disagree on
 * the tile budget.
 */
import { isUuid } from '@/lib/utils';

/**
 * Maximum number of secondary tiles (total tiles = this + 1 primary).
 * 8 secondaries = 9 total windows. Shared by the watch split layout, home
 * picker, and deep-link decoder so rearranging cannot raise the player cap.
 */
export const SECONDARY_LIMIT = 8;

export type MvItemKind = 'stream' | 'chat';

export interface MvSelectionItem {
  kind: MvItemKind;
  /** `stream.id` (roster) or `external_stream.id` (guest temp page). */
  candidateId: string;
}

export interface MvDeepLink {
  /** `stream_event.id` the selection was built from. */
  eventId: string;
  /** Ordered secondary tiles. The primary is the watch page itself. */
  items: MvSelectionItem[];
}

/**
 * `mv=<eventId>~s:<uuid>,c:<uuid>,…`  — `s` mounts a player tile, `c` a
 * chat tile. Kept deliberately dumb (no JSON) so the param survives URL
 * mangling by chat apps and stays human-diffable in logs.
 */
export function encodeMvParam(link: MvDeepLink): string {
  const items = link.items
    .map((it) => `${it.kind === 'chat' ? 'c' : 's'}:${it.candidateId}`)
    .join(',');
  return `${link.eventId}~${items}`;
}

/**
 * Strict parse of the `?mv=` param. Returns null on any malformation —
 * the param is an untrusted URL input, and the caller treats null as
 * "no deep link" rather than an error. Items beyond `SECONDARY_LIMIT`
 * are dropped, not rejected, so an old link keeps working if the limit
 * ever shrinks.
 */
export function decodeMvParam(raw: unknown): MvDeepLink | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 600) return null;
  const tilde = raw.indexOf('~');
  if (tilde <= 0) return null;
  const eventId = raw.slice(0, tilde);
  if (!isUuid(eventId)) return null;
  const items: MvSelectionItem[] = [];
  const seen = new Set<string>();
  for (const part of raw.slice(tilde + 1).split(',')) {
    if (items.length >= SECONDARY_LIMIT) break;
    const m = /^([sc]):([0-9a-f-]{36})$/i.exec(part);
    if (!m) return null;
    const kind: MvItemKind = m[1]!.toLowerCase() === 'c' ? 'chat' : 'stream';
    const candidateId = m[2]!;
    if (!isUuid(candidateId)) return null;
    const key = `${kind}:${candidateId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ kind, candidateId });
  }
  if (items.length === 0) return null;
  return { eventId, items };
}

/** Grid key for the page-primary tile. Not a SelectedItem — primary is implicit. */
export const PRIMARY_TILE_KEY = 'primary';

export function selectedKey(item: MvSelectionItem): string {
  return `${item.kind}:${item.candidateId}`;
}

export function availableTileKeys(selectedItems: readonly MvSelectionItem[]): Set<string> {
  const keys = new Set<string>([PRIMARY_TILE_KEY]);
  for (const item of selectedItems) keys.add(selectedKey(item));
  return keys;
}

/**
 * Combine the picker's visible choices with selections it could not show
 * (their candidate had not loaded yet) into one capped, deduped selection.
 *
 * The picker enforces its own budget against the tiles it can see, so it
 * cannot count unresolved ones — 8 visible picks plus a pending tile would
 * otherwise reach 9 secondaries, one past `SECONDARY_LIMIT`, and land on a
 * tile count `slotGridArea` has no geometry for. Visible choices win the tie:
 * they are what the viewer just explicitly picked.
 */
export function mergeSelection(
  chosen: readonly MvSelectionItem[],
  pending: readonly MvSelectionItem[],
): MvSelectionItem[] {
  const seen = new Set<string>();
  const out: MvSelectionItem[] = [];
  for (const item of [...chosen, ...pending]) {
    if (out.length >= SECONDARY_LIMIT) break;
    const key = selectedKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/**
 * Reconcile a stored/edited slot order against the tiles that actually
 * exist: drop keys whose tile is gone, dedupe, and append newly added tiles
 * at the end (primary first, then selection order). Never returns an empty
 * array — the primary always has a slot.
 */
export function normalizeOrder(
  order: readonly string[],
  selectedItems: readonly MvSelectionItem[],
): string[] {
  const valid = availableTileKeys(selectedItems);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const key of order) {
    if (valid.has(key) && !seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  if (!seen.has(PRIMARY_TILE_KEY)) {
    seen.add(PRIMARY_TILE_KEY);
    out.push(PRIMARY_TILE_KEY);
  }
  for (const item of selectedItems) {
    const key = selectedKey(item);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

/** Exchange two tiles' slots. Promoting is `swapInOrder(order, order[0], key)`. */
export function swapInOrder(order: readonly string[], a: string, b: string): string[] {
  const i = order.indexOf(a);
  const j = order.indexOf(b);
  if (i < 0 || j < 0 || i === j) return [...order];
  const next = [...order];
  next[i] = order[j]!;
  next[j] = order[i]!;
  return next;
}

/**
 * Explicit `grid-area` per visual slot, per tile count — the same boards the
 * `.ts-mv-grid[data-tiles='N']` templates describe, written out so every tile
 * can be placed by rule instead of by document order.
 *
 * This is what lets the DOM order stay frozen. Reordering the rendered array
 * makes React reposition keyed children with `insertBefore`, and re-inserting
 * an `<iframe>` node reloads the embed — swapping two tiles would restart both
 * streams. Positions move; nodes never do.
 *
 * Slot 0 is the hero cell. Values are `row-start / col-start / row-end / col-end`.
 */
const SLOT_AREAS: Readonly<Record<number, readonly string[]>> = {
  1: ['1 / 1 / 2 / 2'],
  2: ['1 / 1 / 2 / 2', '1 / 2 / 2 / 3'],
  3: ['1 / 1 / 3 / 2', '1 / 2 / 2 / 3', '2 / 2 / 3 / 3'],
  4: ['1 / 1 / 4 / 2', '1 / 2 / 2 / 3', '2 / 2 / 3 / 3', '3 / 2 / 4 / 3'],
  5: ['1 / 1 / 3 / 2', '1 / 2 / 2 / 3', '1 / 3 / 2 / 4', '2 / 2 / 3 / 3', '2 / 3 / 3 / 4'],
  6: [
    '1 / 1 / 4 / 2', '1 / 2 / 2 / 3', '1 / 3 / 2 / 4',
    '2 / 2 / 3 / 3', '2 / 3 / 3 / 4', '3 / 2 / 4 / 3',
  ],
  7: [
    '1 / 1 / 4 / 2', '1 / 2 / 2 / 3', '1 / 3 / 2 / 4',
    '2 / 2 / 3 / 3', '2 / 3 / 3 / 4', '3 / 2 / 4 / 3', '3 / 3 / 4 / 4',
  ],
  8: [
    '1 / 1 / 3 / 3', '1 / 3 / 2 / 4', '1 / 4 / 2 / 5',
    '2 / 3 / 3 / 4', '2 / 4 / 3 / 5',
    '3 / 1 / 4 / 2', '3 / 2 / 4 / 3', '3 / 3 / 4 / 4',
  ],
  9: [
    '1 / 1 / 3 / 3', '1 / 3 / 2 / 4', '1 / 4 / 2 / 5',
    '2 / 3 / 3 / 4', '2 / 4 / 3 / 5',
    '3 / 1 / 4 / 2', '3 / 2 / 4 / 3', '3 / 3 / 4 / 4', '3 / 4 / 4 / 5',
  ],
};

/**
 * `undefined` for anything the table doesn't cover, which leaves the tile to
 * the stylesheet's auto-placement — the pre-slot behaviour, and a safe
 * fallback rather than a collapsed grid.
 */
export function slotGridArea(slot: number, tileCount: number): string | undefined {
  const areas = SLOT_AREAS[tileCount];
  if (!areas || slot < 0 || slot >= areas.length) return undefined;
  return areas[slot];
}
