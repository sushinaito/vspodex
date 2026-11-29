/**
 * Stream card row shape + the shared SELECT / projector used by every
 * card-bearing query. Listing queries and the events rail both import from
 * here so they can never disagree about what a card carries.
 */
import { channel, stream, streamClassification, extractEventTags, isFreeChatTitle, sql } from '@tsukimi/db';
import type { Platform, StreamStatus } from '@tsukimi/db';
import type { Column, GetColumnData, SQL } from 'drizzle-orm';
import { getGameFilterLabel } from './game-filters';

export interface StreamCardRow {
  id: string;
  platform: Platform;
  platformVideoId: string;
  title: string;
  status: StreamStatus;
  scheduledStartAt: Date | null;
  actualStartAt: Date | null;
  actualEndAt: Date | null;
  thumbnailUrl: string | null;
  concurrentViewers: number | null;
  channel: {
    id: string;
    slug: string;
    displayName: string;
    avatarUrl: string | null;
    /** CSS hex (e.g. `#b0c4de`). Surfaced as a card accent color. */
    accentColor: string | null;
    /** JP, EN, or null for non-member channels. */
    country: string | null;
  };
  /**
   * Resolved game label for the card/watch chip. Prefers the LLM classifier's
   * free-form `gameCanonical` ("Apex Legends", "Stardew Valley") and falls
   * back to looking up `stream.topic_slug` in the curated GAME_FILTERS list.
   * `slug` is set when the game maps to a filterable slug so the chip can
   * link to `/?game=<slug>`; null when the LLM picked up a game we don't
   * filter on (chip renders as plain text, no link).
   */
  game: { label: string; slug: string | null } | null;
  /**
   * True when a zh-Hant subtitle track exists for this stream (manual local
   * backfill; see subtitle_track). Set by `withSubtitleFlags` on list
   * queries; surfaces as a "中文字幕" badge for Chinese-UI viewers.
   */
  hasSubtitles?: boolean;
  /**
   * True when the local subtitle pipeline is queued for / working on this
   * stream (subtitle_job_status) and no track exists yet. Set alongside
   * `hasSubtitles`; surfaces as a shimmering "字幕準備中" pill in the same
   * card slot the 中文字幕 badge takes over once published.
   */
  hasSubtitlesPending?: boolean;
  /**
   * True when the stream is for YouTube channel members only
   * (`stream.is_members_only`, written by the worker's availability lane).
   * Present only when true, and only on the native D1 path: `streamSelect`
   * and `rowToCard` below serve the frozen PostgreSQL path and never set it.
   * Readers test `=== true`, so a row without the key renders untagged.
   */
  isMembersOnly?: boolean;
  /**
   * True when the archive was made private or removed on YouTube
   * (`stream.archive_unavailable_at`, a D1-only column written by the worker's
   * archive-availability lane). Same rules as `isMembersOnly`: present only
   * when true, only on the native D1 path, read as `=== true`.
   */
  archiveUnavailable?: boolean;
}

// The stream-card select, shared by every card-bearing query and re-used by
// the events module's participant query so the two can never disagree about
// what a card carries. Exported for that reuse; see rowToCard.
export const streamSelect = {
  id: stream.id,
  platform: stream.platform,
  platformVideoId: stream.platformVideoId,
  title: stream.title,
  status: stream.status,
  scheduledStartAt: stream.scheduledStartAt,
  actualStartAt: stream.actualStartAt,
  actualEndAt: stream.actualEndAt,
  thumbnailUrl: stream.thumbnailUrl,
  concurrentViewers: stream.concurrentViewers,
  topicSlug: stream.topicSlug,
  // Joined via a LEFT JOIN on streamClassification — these are NULL for
  // streams the post-ingest LLM pass hasn't seen yet, in which case the chip
  // falls back to the ingest-time `stream.topic_slug` lookup.
  //
  // sql<string | null>`...` because the schema declares the column `.notNull()`
  // and Drizzle would otherwise infer `string`; the LEFT JOIN makes it
  // nullable at runtime. Same pattern as `classifiedAt` below.
  streamType: sql<string | null>`${streamClassification.streamType}`,
  gameCanonical: streamClassification.gameCanonical,
  resolvedTopicSlug: streamClassification.resolvedTopicSlug,
  // Presence (non-null) means the LLM HAS run on this row. We use it in
  // deriveCardGame to distinguish "LLM hasn't classified yet" (fall back to
  // topic_slug regex) from "LLM ran and decided no game" (respect the null;
  // skip the fallback). Without it the watch chip kept showing "Apex Legends"
  // for chat streams whose description contains a sensitivity footer.
  //
  // sql<Date | null>`...` because the column is `.notNull()` in the schema,
  // so Drizzle infers `Date`. The LEFT JOIN above makes it nullable at
  // runtime; without the cast TS thinks every row has a non-null timestamp.
  classifiedAt: sql<Date | null>`${streamClassification.classifiedAt}`,
  channelId: channel.id,
  channelSlug: channel.slug,
  channelDisplayName: channel.displayName,
  channelAvatarUrl: channel.avatarUrl,
  channelAccentColor: channel.accentColor,
  channelCountry: channel.country,
};

// Each `streamSelect` value is either a Drizzle column reference (most of
// them) or a raw `sql<T>` expression (used for `streamType` and
// `classifiedAt`, where we override the columns' `.notNull()` to reflect
// the LEFT JOIN's runtime nullability). `SelectColumnData` covers both: SQL
// expressions surface their generic param, columns go through
// `GetColumnData` which resolves to the actual TypeScript select type
// (including nullability).
type SelectColumnData<T> = T extends SQL<infer U>
  ? U
  : T extends Column
    ? GetColumnData<T>
    : never;
type StreamSelectRow = {
  [K in keyof typeof streamSelect]: SelectColumnData<(typeof streamSelect)[K]>;
};

export function rowToCard(r: StreamSelectRow): StreamCardRow {
  return {
    id: r.id,
    platform: r.platform,
    platformVideoId: r.platformVideoId,
    title: r.title,
    status: r.status,
    scheduledStartAt: r.scheduledStartAt,
    actualStartAt: r.actualStartAt,
    actualEndAt: r.actualEndAt,
    thumbnailUrl: r.thumbnailUrl,
    concurrentViewers: r.concurrentViewers,
    channel: {
      id: r.channelId,
      slug: r.channelSlug,
      displayName: r.channelDisplayName,
      avatarUrl: r.channelAvatarUrl,
      accentColor: r.channelAccentColor,
      country: r.channelCountry,
    },
    game: deriveCardGame({
      streamType: r.streamType,
      gameCanonical: r.gameCanonical,
      resolvedTopicSlug: r.resolvedTopicSlug,
      topicSlug: r.topicSlug,
      classifiedAt: r.classifiedAt,
      title: r.title,
    }),
  };
}

/**
 * Pick the display label + filter slug for the card/watch chip. The LLM's
 * view wins over the ingest-time regex slug — the regex is intentionally
 * permissive (e.g. a 歌 in a description footer flips topic_slug to
 * `karaoke`; "APEX ➫ DPI 800" in a sensitivity footer keeps the apex slug
 * even on a chat stream). The LLM has full context plus a structured
 * `streamType` enum, so we let its decision win once it has run.
 *
 * Priority:
 *   0. Free-chat placeholder room (title matches `isFreeChatTitle`) →
 *      フリーチャット. Checked FIRST, even before `gameCanonical`, because
 *      these rooms never broadcast — any game tag on them comes from a
 *      sensitivity-footer false positive ("APEX:0.4" in the description),
 *      and the title ("Free chat", "🌙FreeしのみんChat🐾") is definitive.
 *   1. LLM `gameCanonical` ("Apex Legends", "Stardew Valley") — definitive
 *      gameplay tag.
 *   2. LLM `streamType` is one of the recognised non-gameplay topics
 *      (chat, karaoke, other — resolved to localized labels in `<GameChip>`).
 *      Collab and watchalong fall through to the hashtag step below.
 *   3. Curated regex slug (`stream.topic_slug`) — ONLY when the LLM
 *      hasn't seen this row yet (`classifiedAt` is null). After the LLM
 *      has run we respect its null decision instead of resurrecting the
 *      regex's stale match.
 *   4. Event-style hashtag pulled from the title (e.g. "#ぶいすぽ激ロー").
 *      Last-resort label so a post-classification stream the LLM flagged
 *      as `collab`/`watchalong`/`other` still shows the host-tagged
 *      event/series name instead of leaving the chip slot empty.
 *      `extractEventTags` already filters out generic tags (#live, #shorts)
 *      and game-name tags via TOPIC_TITLE_RULES, so this doesn't fight
 *      with priorities 1–3.
 *
 * Exported so the events query (which builds StreamCardRow rows from a
 * different SELECT shape) can call it with the same priority logic.
 */
export function deriveCardGame(args: {
  streamType: string | null;
  gameCanonical: string | null;
  resolvedTopicSlug: string | null;
  topicSlug: string | null;
  classifiedAt: Date | null;
  title?: string | null;
}): { label: string; slug: string | null } | null {
  // 0. Free-chat rooms — title beats every other signal. `slug: 'freechat'`
  //    matches the backfilled / ingest-time topic_slug so the chip filters
  //    correctly, and overrides the apex/valorant false positives these
  //    rooms accumulate from their description footers.
  if (isFreeChatTitle(args.title)) {
    return { label: 'freechat', slug: 'freechat' };
  }
  // Real game name beats everything below. Guard against sentinel strings the
  // classifier sometimes persists into `game_canonical` ("null", "None", …):
  // a bare truthiness check lets "null" through and renders a chip literally
  // reading "null" that links to `/?game=null`. Trim + reject the known
  // sentinels so only genuine game names survive.
  const gc = args.gameCanonical?.trim();
  if (gc && !/^(null|none|undefined|nil|nan|n\/a|unknown)$/i.test(gc)) {
    // Only the LLM's own slug — NOT `topicSlug`. The ingest regex is the
    // thing this branch is overruling, so falling back to it produced a chip
    // labelled "Rust" that linked to `?game=apex` (the stale slug the same
    // stream still carries). With no resolved slug the chip filters by its
    // label instead, which `buildCategoryCondition` matches on
    // `game_canonical` — and `canonicalCategoryValue` folds a curated label
    // like "Apex Legends" back onto `apex`, so curated games keep their
    // canonical URL.
    return { label: gc, slug: args.resolvedTopicSlug ?? null };
  }
  if (args.streamType === 'chat') {
    return { label: 'chat', slug: 'chat' };
  }
  if (args.streamType === 'karaoke') {
    return { label: 'karaoke', slug: 'karaoke' };
  }
  if (!args.classifiedAt) {
    // LLM hasn't seen this row yet — fall back to the ingest-time regex
    // slug. Curated GAME_FILTERS slugs only; non-matching topic_slug
    // values surface no chip until the LLM catches up.
    const curated = getGameFilterLabel(args.topicSlug);
    if (curated) return { label: curated, slug: args.topicSlug };
    return null;
  }
  // LLM classified the row but emitted no gameplay/chat/karaoke verdict
  // (collab / watchalong / other). Try a title hashtag as a last resort —
  // slug is null because hashtag-tagged streams aren't part of the curated
  // GAME_FILTERS taxonomy, but the chip is still clickable (the label
  // itself is used as the filter value; see GameChip + buildSharedFilters).
  if (args.title) {
    const tags = extractEventTags(args.title);
    if (tags.length > 0) return { label: tags[0]!, slug: null };
  }
  if (args.streamType === 'other') {
    return { label: 'other', slug: 'other' };
  }
  return null;
}
