/**
 * Wire-shape for stream rows passed from server components into Console
 * client components. Mirrors the shape of `StreamCardRow` in
 * `lib/streams/card-projection.ts`, but with Date fields serialized to ISO strings
 * so the boundary is RSC-safe.
 */

export type StreamPlatform = 'youtube' | 'twitch';
export type StreamStatus = 'scheduled' | 'live' | 'ended';

/**
 * Which feed a card belongs to. Drives the per-variant time label and
 * thumbnail size. (Lived in the now-deleted `row.tsx` while a list view
 * existed; the name is kept so call sites read unchanged.)
 */
export type ConsoleRowVariant = 'live' | 'upcoming' | 'recent';

export interface ConsoleStreamRow {
  id: string;
  platform: StreamPlatform;
  platformVideoId: string;
  title: string;
  status: StreamStatus;
  scheduledStartAt: string | null;
  actualStartAt: string | null;
  actualEndAt: string | null;
  thumbnailUrl: string | null;
  concurrentViewers: number | null;
  channel: {
    id: string;
    slug: string;
    displayName: string;
    avatarUrl: string | null;
    /** CSS hex sourced from VSpo member metadata. Overrides the hash palette. */
    accentColor: string | null;
    /** JP / EN — surfaced as a small badge on rows when present. */
    country: string | null;
  };
  /**
   * Distinct partner channels with an approved collaborator chip on this
   * stream's watch page (LLM-extracted + same-event co-broadcasts). Derived
   * from `briefs.length` on surfaces that bulk-load via
   * `getStreamCollaboratorBriefs`; left undefined elsewhere so the pill
   * silently no-ops on cards that haven't opted in.
   */
  collabCount?: number;
  /**
   * Briefs (avatar + displayName) for the popover that opens off the collab
   * pill. Populated only on surfaces that bulk-load via
   * `getStreamCollaboratorBriefs`. When undefined, the pill renders as a
   * non-interactive count.
   */
  collabBriefs?: CollaboratorPreview[];
  /**
   * Resolved game label + filter slug for the card chip. Mirrors
   * `StreamCardRow.game`; see `deriveCardGame` in lib/streams/card-projection.ts.
   */
  game: { label: string; slug: string | null } | null;
  /** Mirrors `StreamCardRow.hasSubtitles` — "中文字幕" badge for zh locales. */
  hasSubtitles?: boolean;
  /** Present only on the translation archive; replaces the redundant badge. */
  subtitlePublishedAt?: string;
  /** Mirrors `StreamCardRow.hasSubtitlesPending` — "字幕準備中" pill in the
   * same slot while the local pipeline works on this stream. */
  hasSubtitlesPending?: boolean;
  /** Mirrors `StreamCardRow.isMembersOnly`: the "Members only" badge. Present
   * only when true; read it as `=== true`. */
  isMembersOnly?: boolean;
  /** Mirrors `StreamCardRow.archiveUnavailable`: the "Unavailable" badge, which
   * takes precedence over "Members only". Present only when true. */
  archiveUnavailable?: boolean;
}

export interface CollaboratorPreview {
  kind: 'roster' | 'external';
  id: string;
  displayName: string;
  avatarUrl: string | null;
}

import type { StreamCardRow } from '@/lib/streams/card-projection';
import { formatViewerCount, formatViewerCountFull, toIsoOrNull } from '@/lib/utils';

/**
 * Server-side helper. Drops the Date objects in `StreamCardRow` to ISO
 * strings so the row is safe to send to a client component.
 */
export function serializeStream(s: StreamCardRow): ConsoleStreamRow {
  return {
    id: s.id,
    platform: s.platform,
    platformVideoId: s.platformVideoId,
    title: s.title,
    status: s.status,
    scheduledStartAt: toIsoOrNull(s.scheduledStartAt),
    actualStartAt: toIsoOrNull(s.actualStartAt),
    actualEndAt: toIsoOrNull(s.actualEndAt),
    thumbnailUrl: s.thumbnailUrl,
    concurrentViewers: s.concurrentViewers,
    channel: {
      id: s.channel.id,
      slug: s.channel.slug,
      displayName: s.channel.displayName,
      avatarUrl: s.channel.avatarUrl,
      accentColor: s.channel.accentColor,
      country: s.channel.country,
    },
    game: s.game,
    hasSubtitles: s.hasSubtitles,
    hasSubtitlesPending: s.hasSubtitlesPending,
    // Only when true, so an unflagged row carries no extra key on the wire.
    ...(s.isMembersOnly === true ? { isMembersOnly: true } : {}),
    ...(s.archiveUnavailable === true ? { archiveUnavailable: true } : {}),
  };
}

/** Pull the PlaylistStream-shaped slice the playlist provider needs. */
export function toPlaylistItem(s: ConsoleStreamRow) {
  return {
    id: s.id,
    platform: s.platform,
    platformVideoId: s.platformVideoId,
    title: s.title,
    thumbnailUrl: s.thumbnailUrl,
    channel: s.channel,
  };
}

export function formatCount(n: number): string {
  return formatViewerCount(n);
}

/**
 * Grouped, un-abbreviated count — "14,400" where {@link formatCount} gives
 * "14.4K". For the hero metrics, which have the room for it and are the one
 * place the exact audience size is worth reading; feed cards stay compact.
 */
export function formatCountFull(n: number): string {
  return formatViewerCountFull(n);
}

/** Minutes between two ISO timestamps (positive, rounded). */
export function minutesBetween(startISO: string, endISO: string): number {
  const start = new Date(startISO).getTime();
  const end = new Date(endISO).getTime();
  return Math.max(0, Math.round((end - start) / 60_000));
}

/**
 * Format a minute count in YouTube's bottom-right thumbnail style. Stream
 * timestamps are minute-precision (no sub-minute detail), so we always pad
 * the seconds slot with `:00`:
 *   45 min  → "45:00"
 *   67 min  → "1:07:00"
 *   125 min → "2:05:00"
 */
export function formatYoutubeDuration(minutes: number): string {
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return `${m}:00`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return `${h}:${String(rem).padStart(2, '0')}:00`;
}

/**
 * Live ticker variant — formats *seconds* in the same H:MM:SS / M:SS style.
 * Used by the live card thumbnail badge that ticks every second:
 *   325 s  → "5:25"
 *   3787 s → "1:03:07"
 */
export function formatLiveDuration(totalSec: number): string {
  const t = Math.max(0, Math.floor(totalSec));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}
