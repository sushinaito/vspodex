/**
 * What "publicly visible" means on this site, in one place.
 *
 * A moderation decision (channel deactivated / sent back to pending or
 * rejected, or a stream hidden) must hold on EVERY public surface — feeds,
 * watch pages, search, sitemaps, API routes — not only the ones that happen
 * to enumerate rows. Before this module the rule was spelled out as three
 * inline `eq()` calls at dozens of call sites (and as raw SQL text wherever a
 * query ran through `db.execute`), and sites that forgot a clause leaked
 * de-listed content on direct URLs. Every public read goes through these
 * predicates so the rule can never drift per-surface again.
 *
 * Two dialects on purpose: the Drizzle constants for query-builder call
 * sites, and the alias-parameterised text fragments for hand-written SQL
 * (interpolate with `sql.raw(...)`; the aliases are developer constants, not
 * user input).
 */
import { TWITCH_SCHEDULE_PLACEHOLDER_PREFIX } from '@tsukimi/platform';
import { and, eq, ne, notLike, or } from 'drizzle-orm';
import { channel, clipChannel, clipVideo, stream } from './schema';

/**
 * Twitch helix/schedule segments are ingested as synthetic `schedule:<id>`
 * rows with no watchable video until go-live. We exclude them from every
 * public surface — they duplicate YouTube-style upcoming cards poorly and
 * the watch page cannot embed them meaningfully.
 */
export const notTwitchSchedulePlaceholder = or(
  ne(stream.platform, 'twitch'),
  notLike(stream.platformVideoId, `${TWITCH_SCHEDULE_PLACEHOLDER_PREFIX}%`),
)!;

/**
 * A channel is publicly listable when active AND approved. `is_active` is the
 * hard off-switch (left the roster); `review_status` is the moderation queue.
 * Site-wide gates (feeds, chips, event grouping, sitemaps) use the pair.
 */
export const visibleChannel = and(
  eq(channel.isActive, true),
  eq(channel.reviewStatus, 'approved'),
)!;

/**
 * A stream is publicly listable when not hidden and its channel is visible.
 * Callers that surface ENDED streams must additionally require
 * `visibleArchiveStream` — an un-archived ended broadcast is a dead link
 * (nothing to watch, nothing to embed).
 */
export const visibleStream = and(
  eq(stream.isHidden, false),
  visibleChannel,
  notTwitchSchedulePlaceholder,
)!;

/**
 * An ENDED stream the public can still open: visible + has an archive. Live
 * and scheduled streams never need the archive clause — the broadcast itself
 * is the content.
 */
export const visibleArchiveStream = and(
  eq(stream.hasArchive, true),
  visibleStream,
)!;

/**
 * Clips: only from channels an admin has approved (clipChannel has no
 * is_active column — approval is the sole gate). A channel sent back to
 * `pending` by the licence-revocation check disappears from every surface
 * without its clips being deleted; favourites and playlists that reference
 * them survive.
 */
export const visibleClip = and(
  eq(clipVideo.status, 'visible'),
  eq(clipChannel.reviewStatus, 'approved'),
)!;

/** Raw-SQL dialect of `visibleStream` for hand-written queries. */
export function visibleStreamWhere(streamAlias: string, channelAlias: string): string {
  return `${streamAlias}.is_hidden = false AND ${channelAlias}.is_active = true AND ${channelAlias}.review_status = 'approved' AND NOT (${streamAlias}.platform = 'twitch' AND ${streamAlias}.platform_video_id LIKE 'schedule:%')`;
}

/** Raw-SQL dialect of `notTwitchSchedulePlaceholder` for hand-written queries. */
export function notTwitchSchedulePlaceholderWhere(streamAlias: string): string {
  return `NOT (${streamAlias}.platform = 'twitch' AND ${streamAlias}.platform_video_id LIKE 'schedule:%')`;
}

/** Raw-SQL dialect of `visibleChannel` for hand-written queries. */
export function visibleChannelWhere(channelAlias: string): string {
  return `${channelAlias}.is_active = true AND ${channelAlias}.review_status = 'approved'`;
}
