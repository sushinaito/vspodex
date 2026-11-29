import { parsePaneLayout, reconcilePaneLayout, splitPane, type PaneLayout } from '@/lib/multi-view-layout';
import type { ExternalCollaboratorCandidate, LiveGuestCandidate } from '@/lib/streams/multi-view-suggest';
import { isMultiViewLinkId, multiViewLinkFromId, type MultiViewLink } from '@/lib/multi-view-link';
import {
  PRIMARY_TILE_KEY,
  SECONDARY_LIMIT,
  availableTileKeys,
  mergeSelection,
  normalizeOrder,
  selectedKey,
  slotGridArea,
  swapInOrder,
} from '@/lib/multi-view';

// Single source of truth in lib/multi-view.ts — the home-page event picker
// and the shared picker component enforce the same cap and use the same
// slot geometry, so no two surfaces can disagree about the board.
export {
  PRIMARY_TILE_KEY,
  SECONDARY_LIMIT,
  availableTileKeys,
  mergeSelection,
  normalizeOrder,
  selectedKey,
  slotGridArea,
  swapInOrder,
};
export const STORAGE_PREFIX = 'multi-view:layout:';
export const REFRESH_INTERVAL_MS = 60_000;
/**
 * "Reopen my last layout" (settings) applies only to layouts saved this
 * recently. Coming back to a stream shortly after is what it is for; an old
 * layout for an archive should not mount several players (and resume the
 * live-candidate polling a board needs) on its own.
 */
export const LAYOUT_RESTORE_MAX_AGE_MS = 12 * 3600_000;
export const DESKTOP_MEDIA_QUERY = '(min-width: 1024px)';

/**
 * The fields multi-view needs from the watch page's primary stream. The
 * orchestrator (`PlayerSurface`) owns extra player-chrome fields
 * (`status`, `startSeconds`) that never reach this module.
 */
export interface MultiViewPrimary {
  streamId: string;
  platform: 'youtube' | 'twitch';
  videoId: string;
  channelHandle: string | null;
  channelDisplayName: string;
  thumbnailUrl: string | null;
  /**
   * Only `ended` matters here: an archive is a different playback source
   * from its channel's live stream (a Twitch archive's ID is a VOD ID).
   */
  status?: 'scheduled' | 'live' | 'ended';
}

export interface LiveCandidate {
  externalAccount?: string;
  /** Added by the viewer from a pasted link; see lib/multi-view-link.ts. */
  isLink?: true;
  /** An ended broadcast. Only ever the page primary; its Twitch ID is a VOD. */
  isArchive?: true;
  /** An external guest of other live member streams (their display names). */
  guestOf?: string[];
  id: string;
  platform: 'youtube' | 'twitch';
  platformVideoId: string;
  title: string;
  thumbnailUrl: string | null;
  concurrentViewers: number | null;
  channel: {
    id: string;
    slug: string;
    displayName: string;
    avatarUrl: string | null;
    platformHandle: string | null;
  };
}

export interface LiveResponse {
  items: LiveCandidate[];
}

export type SelectedKind = 'stream' | 'chat';

/** A user-picked secondary slot. The same candidate may appear twice (once per kind). */
export interface SelectedItem {
  kind: SelectedKind;
  /** Matches `LiveCandidate.id` (= `Stream.id`). */
  candidateId: string;
}

export interface StoredLayout {
  layout?: PaneLayout | null;
  selectedItems: SelectedItem[];
  /**
   * Default slot order: `order[0]` carries the main badge, and the rest
   * fill the board in sequence. Contains `PRIMARY_TILE_KEY` plus one key per
   * selected item. Optional because layouts written before slot ordering
   * existed have no such field — {@link normalizeOrder} derives one.
   */
  order?: string[];
  /** When the layout was written (ms). Absent on layouts saved before it existed. */
  savedAt?: number;
}

export interface ResolvedSlot {
  item: SelectedItem;
  candidate: LiveCandidate;
}

export function isTileMuted(tileKey: string, unmutedKeys: ReadonlySet<string>): boolean {
  return !unmutedKeys.has(tileKey);
}

/** Initialize audio with one audible source, independently of visual order. */
export function unmuteSolo(tileKey: string): Set<string> {
  return new Set([tileKey]);
}

export function toggleUnmuted(prev: ReadonlySet<string>, tileKey: string): Set<string> {
  const next = new Set(prev);
  if (next.has(tileKey)) next.delete(tileKey);
  else next.add(tileKey);
  return next;
}

export function setTileMuted(prev: ReadonlySet<string>, tileKey: string, muted: boolean): Set<string> {
  const next = new Set(prev);
  if (muted) next.delete(tileKey);
  else next.add(tileKey);
  return next;
}

function streamTileKeys(items: readonly SelectedItem[]): Set<string> {
  return new Set(
    items.filter((item) => item.kind === 'stream').map((item) => selectedKey(item)),
  );
}

/**
 * A whole-layout activation is an explicit request to start the primary and
 * every selected stream once. Chat tiles never participate.
 */
export function activationAutoplayKeys(items: readonly SelectedItem[]): Set<string> {
  if (items.length === 0) return new Set();
  return new Set([PRIMARY_TILE_KEY, ...streamTileKeys(items)]);
}

/**
 * Picker edits arm only newly added streams. Existing tiles keep their
 * settled state, so opening and closing the picker cannot revive a paused
 * player. Moving from zero secondaries to any selection also arms primary.
 */
export function pendingAutoplayAfterSelection(
  current: ReadonlySet<string>,
  previousItems: readonly SelectedItem[],
  nextItems: readonly SelectedItem[],
): Set<string> {
  if (nextItems.length === 0) return new Set();

  const previousStreamKeys = streamTileKeys(previousItems);
  const nextStreamKeys = streamTileKeys(nextItems);
  const next = new Set(
    [...current].filter(
      (key) => key === PRIMARY_TILE_KEY || nextStreamKeys.has(key),
    ),
  );

  if (previousItems.length === 0) next.add(PRIMARY_TILE_KEY);
  for (const key of nextStreamKeys) {
    if (!previousStreamKeys.has(key)) next.add(key);
  }
  return next;
}

export function settlePendingAutoplay(
  current: Set<string>,
  tileKey: string,
): Set<string> {
  if (!current.has(tileKey)) return current;
  const next = new Set(current);
  next.delete(tileKey);
  return next;
}

/** Twitch must wait for the picker to stop overlapping its iframe. */
export function shouldRequestMultiViewAutoplay(
  platform: 'youtube' | 'twitch',
  tileKey: string,
  pending: ReadonlySet<string>,
  panelOpen: boolean,
): boolean {
  return platform === 'youtube' || (pending.has(tileKey) && !panelOpen);
}

/** Hero falls back to the page primary when its tile was removed. */
export function resolveHeroKey(heroKey: string, availableKeys: ReadonlySet<string>): string {
  if (availableKeys.has(heroKey)) return heroKey;
  return PRIMARY_TILE_KEY;
}

/** A stored layout the settings page may reopen on its own; see LAYOUT_RESTORE_MAX_AGE_MS. */
export function isLayoutFresh(savedAt: number | undefined, now = Date.now()): boolean {
  return savedAt !== undefined && savedAt <= now && now - savedAt <= LAYOUT_RESTORE_MAX_AGE_MS;
}

export function heroIsChatTile(heroKey: string): boolean {
  return heroKey.startsWith('chat:');
}

/**
 * Audio after the main tile changes. By default audio belongs to stream keys,
 * so moving the main tile keeps every mute choice. Viewers who opted into
 * "audio follows main" hear only the new main tile. A chat tile has no audio
 * and never takes the sound from the streams.
 */
export function audioAfterMainChange(
  unmutedKeys: Set<string>,
  mainKey: string,
  followMain: boolean,
): Set<string> {
  if (!followMain || heroIsChatTile(mainKey)) return unmutedKeys;
  return unmuteSolo(mainKey);
}

export function readLayout(streamId: string): StoredLayout {
  if (typeof window === 'undefined') return { selectedItems: [] };
  try {
    const raw = window.localStorage.getItem(STORAGE_PREFIX + streamId);
    if (!raw) return { selectedItems: [] };
    const parsed = JSON.parse(raw) as {
      selectedItems?: unknown;
      selectedIds?: unknown;
      order?: unknown;
      layout?: unknown;
      mainSplit?: { key?: unknown; edge?: unknown };
      savedAt?: unknown;
    };
    const savedAt = typeof parsed?.savedAt === 'number' && Number.isFinite(parsed.savedAt)
      ? { savedAt: parsed.savedAt } : {};
    const order = Array.isArray(parsed?.order)
      ? parsed.order.filter((x: unknown): x is string => typeof x === 'string')
      : undefined;
    // New format
    if (Array.isArray(parsed?.selectedItems)) {
      const items: SelectedItem[] = [];
      for (const x of parsed.selectedItems) {
        if (
          x &&
          typeof x === 'object' &&
          'candidateId' in x &&
          'kind' in x &&
          typeof (x as { candidateId: unknown }).candidateId === 'string' &&
          storedIdResolvable((x as { candidateId: string }).candidateId) &&
          ((x as { kind: unknown }).kind === 'stream' || (x as { kind: unknown }).kind === 'chat')
        ) {
          items.push({
            kind: (x as { kind: SelectedKind }).kind,
            candidateId: (x as { candidateId: string }).candidateId,
          });
        }
      }
      const keys = normalizeOrder(order ?? [], items);
      let layout = parsePaneLayout(parsed.layout);
      // Migrate the short-lived main-only split to the same general layout.
      const legacy = parsed.mainSplit;
      if (!layout && legacy && typeof legacy.key === 'string'
        && (legacy.edge === 'top' || legacy.edge === 'bottom')) {
        layout = splitPane(reconcilePaneLayout(null, keys), legacy.key, keys[0]!, legacy.edge);
      }
      return { selectedItems: items, order, ...(layout ? { layout: reconcilePaneLayout(layout, keys) } : {}), ...savedAt };
    }
    // Migrate from the previous shape (`selectedIds: string[]`) by treating
    // every prior selection as a stream-kind tile.
    if (Array.isArray(parsed?.selectedIds)) {
      const items = parsed.selectedIds
        .filter((x: unknown): x is string => typeof x === 'string' && storedIdResolvable(x))
        .map<SelectedItem>((id) => ({ kind: 'stream', candidateId: id }));
      return { selectedItems: items };
    }
  } catch {
    // ignore JSON parse / storage errors
  }
  return { selectedItems: [] };
}

/**
 * Unresolved stored IDs are normally kept so slow discovery cannot delete a
 * tile. A malformed pasted-link ID can never resolve, though, and would hold
 * an invisible, unremovable slot against the window budget.
 */
function storedIdResolvable(id: string): boolean {
  return !isMultiViewLinkId(id) || multiViewLinkFromId(id) !== null;
}

export function writeLayout(streamId: string, layout: StoredLayout): void {
  if (typeof window === 'undefined') return;
  try {
    if (layout.selectedItems.length === 0) {
      window.localStorage.removeItem(STORAGE_PREFIX + streamId);
    } else {
      window.localStorage.setItem(STORAGE_PREFIX + streamId, JSON.stringify({ ...layout, savedAt: Date.now() }));
    }
  } catch {
    // ignore quota errors
  }
}

export function primaryToCandidate(primary: MultiViewPrimary): LiveCandidate {
  return {
    ...(primary.status === 'ended' ? { isArchive: true as const } : {}),
    id: primary.streamId,
    platform: primary.platform,
    platformVideoId: primary.videoId,
    title: primary.channelDisplayName,
    thumbnailUrl: primary.thumbnailUrl,
    concurrentViewers: null,
    channel: {
      id: primary.streamId,
      slug: '',
      displayName: primary.channelDisplayName,
      avatarUrl: null,
      platformHandle: primary.channelHandle,
    },
  };
}

/**
 * Externals don't live in `/api/streams/live` (it only joins the roster
 * `channel` table). They come in as a server prop and get converted to the
 * same `LiveCandidate` shape so the candidate panel + player tile can
 * consume them identically. The synthetic `channel.id` reuses
 * `external_stream.id` — externals have no roster channel row, and the
 * field is only used as a React key here.
 */
export function externalToCandidate(ext: ExternalCollaboratorCandidate): LiveCandidate {
  return {
    id: ext.streamId,
    ...(ext.externalStreamerId ? {externalAccount:`${ext.externalStreamerId}:${ext.platform}`} : {}),
    platform: ext.platform,
    platformVideoId: ext.platformVideoId,
    title: ext.title,
    thumbnailUrl: ext.thumbnailUrl,
    concurrentViewers: null,
    channel: {
      id: ext.streamId,
      slug: '',
      displayName: ext.displayName,
      avatarUrl: ext.avatarUrl,
      platformHandle: ext.channelHandle,
    },
  };
}

/**
 * A guest found on another member's live stream. Guests of this page's own
 * stream come from the server prop instead and are dropped here, as is the
 * page's own stream from the host list.
 */
export function guestCandidates(
  guests: readonly LiveGuestCandidate[],
  primaryStreamId: string,
  ownGuestIds: readonly string[],
): LiveCandidate[] {
  const own = new Set(ownGuestIds);
  return guests.flatMap((g) => {
    // Response data: ignore anything that is not a well-formed guest row.
    if (!Array.isArray(g?.hosts) || typeof g.streamId !== 'string') return [];
    if (own.has(g.streamId) || g.hosts.some((h) => h.streamId === primaryStreamId)) return [];
    const hosts = g.hosts.map((h) => h.displayName).filter((name) => typeof name === 'string' && name);
    return hosts.length ? [{ ...externalToCandidate(g), guestOf: hosts }] : [];
  });
}

/**
 * A pasted link rendered as a candidate. Only the embed identifiers are
 * known up front; the YouTube player reports the real channel name and title
 * once it loads (`info`), so the label improves without any API request.
 */
export function linkToCandidate(id: string, info?: LinkVideoInfo): LiveCandidate | null {
  const link = multiViewLinkFromId(id);
  if (!link) return null;
  const base = { id, isLink: true as const, concurrentViewers: null };
  if (link.platform === 'youtube') {
    return {
      ...base,
      platform: 'youtube',
      platformVideoId: link.videoId,
      title: info?.title || `youtu.be/${link.videoId}`,
      thumbnailUrl: `https://i.ytimg.com/vi/${link.videoId}/mqdefault.jpg`,
      channel: { id, slug: '', displayName: info?.author || 'YouTube', avatarUrl: null, platformHandle: null },
    };
  }
  if ('channel' in link) {
    return {
      ...base,
      platform: 'twitch',
      // Twitch live embeds address the channel, never a broadcast ID.
      platformVideoId: link.channel,
      title: `twitch.tv/${link.channel}`,
      thumbnailUrl: `https://static-cdn.jtvnw.net/previews-ttv/live_user_${link.channel}-320x180.jpg`,
      channel: { id, slug: '', displayName: link.channel, avatarUrl: null, platformHandle: link.channel },
    };
  }
  return {
    ...base,
    platform: 'twitch',
    platformVideoId: link.video,
    title: `twitch.tv/videos/${link.video}`,
    thumbnailUrl: null,
    // No login: the player embeds the VOD by ID, and there is no chat to offer.
    channel: { id, slug: '', displayName: 'Twitch', avatarUrl: null, platformHandle: null },
  };
}

/** What the YouTube player can tell us about a pasted video once it loads. */
export interface LinkVideoInfo {
  title: string | null;
  author: string | null;
  /** `false` only when the player positively reports a non-live video. */
  isLive: boolean | null;
}

/**
 * A pasted link that names a stream we already know resolves to that
 * candidate, so it keeps its avatar, viewer count and chat handle, and can
 * never become a second tile of the same broadcast.
 */
export function findLinkedCandidate(
  link: MultiViewLink,
  candidates: Iterable<LiveCandidate>,
): LiveCandidate | undefined {
  for (const candidate of candidates) {
    if (candidate.platform !== link.platform || candidate.isLink) continue;
    if ('videoId' in link && candidate.platformVideoId === link.videoId) return candidate;
    // Twitch VOD IDs and broadcast IDs are separate namespaces: a VOD only
    // resolves to an archive, never to a live candidate with matching digits,
    if ('video' in link && candidate.isArchive && candidate.platformVideoId === link.video) return candidate;
    // and a channel link names the live stream, never the channel's archive.
    if ('channel' in link && !candidate.isArchive
      && candidate.channel.platformHandle?.toLowerCase() === link.channel) return candidate;
  }
  return undefined;
}

/**
 * Candidate map used to materialize tiles. Extras are inserted first so a
 * fresher `/api/streams/live` row (same id) wins the viewer-count display
 * while the extra remains the resolution fallback.
 */
export function buildCandidatesById(
  primary: MultiViewPrimary,
  extraCandidates: readonly LiveCandidate[],
  liveApiCandidates: readonly LiveCandidate[],
  externalCandidates: readonly LiveCandidate[],
  /** Guests currently live with other members (picker discovery). */
  guestCandidates: readonly LiveCandidate[] = [],
): Map<string, LiveCandidate> {
  const m = new Map<string, LiveCandidate>();
  m.set(primary.streamId, primaryToCandidate(primary));
  for (const c of extraCandidates) m.set(c.id, c);
  for (const c of liveApiCandidates) m.set(c.id, c);
  // Same provenance rule as the account replacement below: a retained tile
  // keeps its first broadcast's key after this host advances its payload,
  // so discovery must not overwrite an entry discovery did not supply.
  for (const c of guestCandidates) {
    const prior = m.get(c.id);
    if (!prior || prior.guestOf) m.set(c.id, c);
  }
  for (const c of externalCandidates) m.set(c.id, c);
  // Keep the viewer's selected tile key/audio/layout while replacing the
  // broadcast payload. Same identity AND platform are required; an unrelated
  // tomorrow's host cannot supply these host-scoped external candidates.
  const current = new Map(externalCandidates.filter(c=>c.externalAccount).map(c=>[c.externalAccount,c]));
  // Provenance: guest discovery may only advance a payload that guest
  // discovery supplied (it carries `guestOf`). The picker's last guest
  // response is kept while it is closed, so it must never roll back a tile
  // this host's newer data advanced, e.g. once this host ends.
  const discovered = new Map(guestCandidates.filter(c=>c.externalAccount).map(c=>[c.externalAccount,c]));
  const aliases = new Map<string, LiveCandidate>();
  // Retained payloads precede event extras. Preserve the retained reference if
  // the same old key is also supplied by a stale event/deep-link candidate.
  for (const old of extraCandidates) if (!aliases.has(old.id)) aliases.set(old.id, old);
  for (const old of aliases.values()) {
    const replacement = !old.externalAccount ? undefined
      : current.get(old.externalAccount) ?? (old.guestOf ? discovered.get(old.externalAccount) : undefined);
    if (replacement) {
      // Retention compares objects by identity. Reuse an unchanged alias even
      // when its stable tile key differs from the replacement broadcast ID.
      m.set(old.id, sameCandidatePayload(old, replacement)
        ? old : replacement.id === old.id ? replacement : { ...replacement, id: old.id });
    }
  }
  return m;
}

/** Compare all rendered payload fields, excluding the stable tile key. */
function sameCandidatePayload(a: LiveCandidate, b: LiveCandidate): boolean {
  return a.externalAccount === b.externalAccount && a.platform === b.platform
    && a.platformVideoId === b.platformVideoId && a.title === b.title
    && a.thumbnailUrl === b.thumbnailUrl && a.concurrentViewers === b.concurrentViewers
    && a.channel.id === b.channel.id && a.channel.slug === b.channel.slug
    && a.channel.displayName === b.channel.displayName
    && a.channel.avatarUrl === b.channel.avatarUrl
    && a.channel.platformHandle === b.channel.platformHandle
    // The "with ⟨member⟩" tag and its picker group are rendered from this.
    && (a.guestOf ?? []).join('\u0000') === (b.guestOf ?? []).join('\u0000');
}

/**
 * Tile keys stay stable; these are the separate keys under which two
 * candidates would play the same media. Any shared key means one tile.
 *
 * Sources name media differently, so the keys are namespaced by what they
 * identify: the candidate itself (or its external account), a database row's
 * broadcast, a YouTube video, a Twitch VOD, a Twitch login. The login key is
 * what lets a pasted Twitch channel and a roster row discovered later
 * collapse to one tile. Namespaces never mix, not even in the identity key: a
 * Twitch VOD ID is not a broadcast ID, and an all-digit login is not a VOD.
 */
export function playbackKeys(candidate: LiveCandidate): string[] {
  const link = candidate.isLink ? multiViewLinkFromId(candidate.id) : null;
  const keys = [`identity:${candidate.externalAccount ?? candidate.id}`];
  const twitchVod = link && 'video' in link ? link.video
    : candidate.isArchive && candidate.platform === 'twitch' ? candidate.platformVideoId : null;
  if (twitchVod) keys.push(`twitch-vod:${twitchVod}`);
  else if (!candidate.isLink) keys.push(`broadcast:${candidate.platform}:${candidate.platformVideoId}`);
  else if (link?.platform === 'youtube') keys.push(`broadcast:youtube:${link.videoId}`);
  // A Twitch archive plays a VOD, not its channel's live stream.
  const login = candidate.platform === 'twitch' && !twitchVod
    ? candidate.channel.platformHandle?.toLowerCase() : undefined;
  if (login) keys.push(`twitch-channel:${login}`);
  return keys;
}

export function samePlayback(a: LiveCandidate, b: LiveCandidate): boolean {
  const keys = new Set(playbackKeys(a));
  return playbackKeys(b).some((key) => keys.has(key));
}

/**
 * One candidate ID per playback source across kinds. A screen and a chat can
 * name the same source through different IDs (a pasted link, then the roster
 * row discovered later); the picker matches rows by ID, so it would lose one
 * of them. Incoming items adopt the ID an already-selected (or earlier
 * incoming) item uses for that source. Items already selected keep theirs,
 * so a mounted tile is never renamed. Index-aligned with `next`.
 */
export function adoptSelectedAliases(
  next: readonly SelectedItem[],
  current: readonly SelectedItem[],
  candidates: ReadonlyMap<string, LiveCandidate>,
): SelectedItem[] {
  const selected = new Set(current.map(selectedKey));
  const owners = current.flatMap((item) => candidates.get(item.candidateId) ?? []);
  return next.map((item) => {
    const candidate = candidates.get(item.candidateId);
    if (!candidate || selected.has(selectedKey(item))) return item;
    const owner = owners.find((o) => o.id !== candidate.id && samePlayback(o, candidate));
    if (owner) return { kind: item.kind, candidateId: owner.id };
    owners.push(candidate);
    return item;
  });
}

/** First selection wins, so an open tile keeps its key, player and audio. */
export function dedupeSelection(
  items: readonly SelectedItem[], candidates: ReadonlyMap<string, LiveCandidate>,
): SelectedItem[] {
  const seen = new Set<string>();
  return items.filter(item => {
    const candidate = candidates.get(item.candidateId);
    const keys = (candidate ? playbackKeys(candidate) : [`id:${item.candidateId}`])
      .map((key) => `${item.kind}:${key}`);
    if (keys.some(key => seen.has(key))) return false;
    keys.forEach(key => seen.add(key));
    return true;
  });
}

/** Pair selected items with their resolved candidate; skip IDs not in the map. */
export function resolveSecondarySlots(
  selectedItems: readonly SelectedItem[],
  candidatesById: ReadonlyMap<string, LiveCandidate>,
): ResolvedSlot[] {
  const slots: ResolvedSlot[] = [];
  for (const item of dedupeSelection(selectedItems, candidatesById)) {
    const candidate = candidatesById.get(item.candidateId);
    if (!candidate) continue;
    slots.push({ item, candidate });
  }
  return slots;
}

/**
 * Banner / auto-enter dispatch only `{ kind: 'stream', candidateId }`.
 * Tiles materialize only when each ID is in extraCandidates or the live
 * API snapshot — the watch page must seed roster extras so a collaborator
 * outside the top-24 cap still renders.
 */
export function resolveActivatedStreamTiles(
  candidateIds: readonly string[],
  extraCandidates: readonly LiveCandidate[],
  liveApiCandidates: readonly LiveCandidate[],
  primary: MultiViewPrimary,
): ResolvedSlot[] {
  const selectedItems: SelectedItem[] = candidateIds.map((candidateId) => ({
    kind: 'stream',
    candidateId,
  }));
  return resolveSecondarySlots(
    selectedItems,
    buildCandidatesById(primary, extraCandidates, liveApiCandidates, []),
  );
}
