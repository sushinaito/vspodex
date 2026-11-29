/**
 * Category vocabulary shared by the search page, the `<GameChip>` on stream
 * cards, the `/category` directory and the `/streams?game=` browse page.
 *
 * A "category" is whatever value travels in the `game` query param. Three
 * shapes end up in there, and they all have to keep working:
 *
 *   1. A curated `GAME_FILTERS` slug — `apex`, `valorant`, `karaoke`. These
 *      match `stream.topic_slug` (written by the ingest-time regex in
 *      packages/db/src/topic.ts) and `stream_classification.resolved_topic_slug`.
 *   2. A free-form LLM game name — `Stardew Valley`, `League of Legends`.
 *      These only exist in `stream_classification.game_canonical`.
 *   3. A *stream type* — 雑談 / 歌枠 / 同時視聴 / コラボ. These live in
 *      `stream_classification.stream_type` as `chat` / `karaoke` /
 *      `watchalong` / `collab` and, until this module existed, had NO query
 *      path at all: `deriveCardGame` renders a 雑談 chip with `slug: null`,
 *      so the chip pushed `?game=雑談`, which was matched against
 *      topic_slug / resolved_topic_slug / game_canonical / title-hashtag —
 *      none of which ever contain the string 雑談. Every 雑談 chip click
 *      returned an empty feed (verified: 0 rows for the chip's own filter
 *      against 1,646 `stream_type = 'chat'` rows).
 *
 * This module owns the (3) vocabulary plus the alias table that lets a typed
 * search query ("zatsudan", "karaoke", "watch along") reach it. The SQL that
 * consumes it is `buildCategoryCondition` in ./queries.
 *
 * Kept free of Drizzle imports so client components (`<GameChip>`) can import
 * the label helpers without dragging the `postgres` driver into the browser
 * bundle — the same constraint that split `game-filters.ts` out of `queries.ts`.
 */

import { GAME_FILTERS, getGameFilterLabel } from './game-filters';
import { normalizeSearchText } from './game-aliases';
import { translate, type Locale, type TranslationKey } from '@/lib/i18n';

type CategoryKind = 'game' | 'type';

interface CategoryDescriptor {
  /** Value carried in `?game=` — what a chip pushes and `/streams` reads. */
  value: string;
  /** Display label. Japanese for the type categories, matching the chips. */
  label: string;
  kind: CategoryKind;
}

interface TypeCategory extends CategoryDescriptor {
  kind: 'type';
  /**
   * `stream_classification.stream_type` values this category selects. Empty
   * for `freechat`, which is a topic_slug rather than an LLM stream type —
   * it still belongs here because it behaves like a type to the user (a
   * placeholder room, not a game).
   */
  streamTypes: string[];
  /**
   * Query aliases, written in their natural spelling. Must include the label
   * itself and the value itself so a chip URL round-trips, plus the romaji /
   * English / Chinese spellings a user is likely to type. Normalized (case-
   * and kana-folded) once at module load below — comparisons always run
   * folded-vs-folded, so hiragana entries here keep matching after the query
   * side started folding through `normalizeSearchText`.
   */
  aliases: string[];
}

/**
 * Non-game categories. `value` is the canonical (ASCII, URL-clean) form used
 * by newly generated links; the Japanese label is kept as an alias so the
 * legacy `?game=雑談` URLs a card chip already pushes still resolve.
 */
const TYPE_CATEGORY_TABLE: readonly TypeCategory[] = [
  {
    value: 'chat',
    label: '雑談',
    kind: 'type',
    streamTypes: ['chat'],
    aliases: [
      'chat',
      '雑談',
      '雜談',
      '杂谈',
      '闲聊',
      '閒聊',
      'ざつだん',
      'zatsudan',
      'just chatting',
      'talk',
      'freetalk',
      'free talk',
      'おしゃべり',
    ],
  },
  {
    value: 'karaoke',
    label: '歌枠',
    kind: 'type',
    streamTypes: ['karaoke'],
    aliases: [
      'karaoke',
      '歌枠',
      'うた枠',
      'うたわく',
      'utawaku',
      'カラオケ',
      '歌回',
      '唱歌',
      '唱歌回',
      'singing',
      'sing',
    ],
  },
  {
    value: 'watchalong',
    label: '同時視聴',
    kind: 'type',
    streamTypes: ['watchalong'],
    aliases: [
      'watchalong',
      'watch along',
      'watch-along',
      '同時視聴',
      '同时视听',
      '同步观看',
      '同步觀看',
      '一起看',
      'どうじしちょう',
    ],
  },
  {
    value: 'collab',
    label: 'コラボ',
    kind: 'type',
    streamTypes: ['collab'],
    aliases: ['collab', 'collaboration', 'コラボ', '联动', '聯動', '合作'],
  },
  {
    value: 'other',
    label: 'その他',
    kind: 'type',
    streamTypes: ['other'],
    aliases: ['other', 'その他', '其他', 'そのた', 'sonota'],
  },
  {
    value: 'freechat',
    label: 'フリーチャット',
    kind: 'type',
    // No stream_type: free-chat rooms are identified by title (see
    // `isFreeChatTitle`) and carry `topic_slug = 'freechat'`, which the
    // slug arm of buildCategoryCondition already matches.
    streamTypes: [],
    aliases: ['freechat', 'free chat', 'フリーチャット', 'フリチャ', '待機所', '自由聊天'],
  },
];

/**
 * The comparison-ready table: aliases folded through the same `normalize` the
 * query side uses. When #755 switched `normalize` from `trim().toLowerCase()`
 * to the kana-folding `normalizeSearchText`, only the QUERY side folded — the
 * table still held raw hiragana, so ざつだん・おしゃべり・うた枠・うたわく・
 * どうじしちょう could never match a folded query again (the query arrives as
 * ザツダン, the table said ざつだん). Folding is applied to the stored side
 * exactly once, here, mirroring how `game-aliases.ts` pre-normalizes
 * GAME_ALIASES at module load; every lookup below then compares
 * folded-vs-folded.
 */
export const TYPE_CATEGORIES: readonly TypeCategory[] = TYPE_CATEGORY_TABLE.map((c) => ({
  ...c,
  aliases: c.aliases.map((a) => normalize(a)),
}));

/** Curated game slugs, as category descriptors. */
const GAME_CATEGORIES: readonly CategoryDescriptor[] = GAME_FILTERS.map((g) => ({
  value: g.slug,
  label: g.label,
  kind: 'game' as const,
}));

/**
 * Case- and kana-folded comparison key, shared by every lookup in this file.
 *
 * Was a bare `trim().toLowerCase()`, which left the type vocabulary
 * script-sensitive: the 歌枠 category lists `カラオケ` as an alias, so a
 * viewer who typed からおけ — the same word, one IME convert-key away —
 * matched nothing. `normalizeSearchText` folds hiragana onto katakana and
 * full-width onto half-width, so one spelling per alias suffices.
 *
 * Folding cannot collide two distinct categories (none differ only by kana
 * form) — but it MUST be applied to both sides of every comparison. The
 * alias table is folded once at module load (see TYPE_CATEGORIES); folding
 * only the query, as the first version of this change did, silently killed
 * every hiragana alias in the table.
 */
function normalize(s: string): string {
  return normalizeSearchText(s);
}

/**
 * Find the type category a `?game=` value denotes, if any. Matching is exact
 * (after case-folding) against the value, label, and alias list — NOT a
 * substring test. A substring test would make `?game=Chatting Simulator`
 * silently select every 雑談 stream.
 */
export function findTypeCategory(value: string): TypeCategory | null {
  const v = normalize(value);
  if (!v) return null;
  return TYPE_CATEGORIES.find((c) => c.aliases.includes(v) || normalize(c.value) === v) ?? null;
}

/**
 * `stream_classification.stream_type` values a `?game=` filter should also
 * match. Empty for ordinary game filters — the caller then relies on the
 * slug / game_canonical / hashtag arms alone.
 */
export function resolveCategoryStreamTypes(value: string): string[] {
  return findTypeCategory(value)?.streamTypes ?? [];
}

/**
 * True when the value denotes a stream type rather than a game. Callers use
 * it to skip the title-hashtag arm of the filter: `#chat` / `#collab` appear
 * in unrelated titles often enough to poison a structured type filter, and a
 * type is never expressed as a hashtag in the first place.
 */
export function isTypeCategory(value: string): boolean {
  return findTypeCategory(value) !== null;
}

const TYPE_CATEGORY_LABEL_KEYS = {
  chat: 'category.type.chat',
  karaoke: 'category.type.karaoke',
  watchalong: 'category.type.watchalong',
  collab: 'category.type.collab',
  other: 'category.type.other',
  freechat: 'category.type.freechat',
} as const satisfies Record<string, TranslationKey>;

/** i18n key for a stream-type category value, if any. */
function getTypeCategoryLabelKey(value: string): TranslationKey | null {
  const type = findTypeCategory(value);
  if (!type) return null;
  return TYPE_CATEGORY_LABEL_KEYS[type.value as keyof typeof TYPE_CATEGORY_LABEL_KEYS] ?? null;
}

/**
 * Localized label for a stream-type category. Client components pass `t` from
 * `useI18n`; server components use {@link getCategoryLabel} with a locale.
 */
export function localizedCategoryLabel(
  value: string,
  fallbackLabel: string,
  t: (key: TranslationKey, values?: Record<string, string | number>) => string,
): string {
  const key = getTypeCategoryLabelKey(value);
  return key ? t(key) : fallbackLabel;
}

/**
 * Display label for a category value in the given locale. Stream types are
 * translated; curated game slugs and free-form LLM names pass through as before.
 */
export function getCategoryLabel(value: string, locale: Locale): string {
  const key = getTypeCategoryLabelKey(value);
  if (key) return translate(locale, key);
  return getGameFilterLabel(value) ?? value;
}

/**
 * Canonical `?game=` value for a category the user reached by typing. Folds
 * the aliases onto one URL so `zatsudan`, `雑談`, and `chat` all land on the
 * same page (and the same Next cache entry).
 */
export function canonicalCategoryValue(value: string): string {
  const type = findTypeCategory(value);
  if (type) return type.value;
  const v = normalize(value);
  const game = GAME_CATEGORIES.find((g) => normalize(g.value) === v || normalize(g.label) === v);
  return game ? game.value : value.trim();
}

/**
 * Static category suggestions for a typed search query — the curated game
 * slugs plus the type vocabulary. Free-form game names ("Monster Hunter
 * Wilds") aren't here because they live in the database; `searchCategories`
 * in lib/search/queries.ts unions those in.
 *
 * Matching is substring-on-alias in BOTH directions, unlike `findTypeCategory`
 * above: a suggestion list is allowed to be generous because the user still
 * has to click the result, whereas a filter that over-matches silently
 * returns the wrong streams.
 */
export function suggestCategories(query: string): CategoryDescriptor[] {
  const q = normalize(query);
  if (!q) return [];
  const out: CategoryDescriptor[] = [];
  for (const c of TYPE_CATEGORIES) {
    if (c.aliases.some((a) => a.includes(q) || q.includes(a))) {
      out.push({ value: c.value, label: c.label, kind: 'type' });
    }
  }
  for (const g of GAME_CATEGORIES) {
    const slug = normalize(g.value);
    const label = normalize(g.label);
    if (slug.includes(q) || label.includes(q) || q.includes(slug) || q.includes(label)) {
      out.push(g);
    }
  }
  return out;
}

/**
 * URL for browsing one category's streams — the unified `/streams` page with
 * the game facet set (the old `/category?game=` archive 308s here). A bare
 * `/category` is still the directory wall.
 *
 * `tab` picks the status tab: a chip on a live or scheduled card should land
 * on the live / upcoming streams of that game, not on the Past archive.
 */
export function categoryHref(value: string, tab: 'live' | 'upcoming' | null = null): string {
  const path = tab ? `/streams/${tab}` : '/streams';
  return `${path}?game=${encodeURIComponent(canonicalCategoryValue(value))}`;
}

/** A category suggestion with the size of the archive behind it. */
export interface CategoryHit extends CategoryDescriptor {
  /** Streams classified into this category. 0 when the count is unknown. */
  count: number;
}

/**
 * Fold free-form classifier game names onto the static vocabulary.
 *
 * Shared by the server-side `/search` section (`searchCategories`) and the
 * client-side autocomplete index, so both surfaces list the same categories
 * in the same order for a given query.
 *
 * Two rules, both learned from what the un-merged version rendered:
 *
 *   1. **Static vocabulary first.** An exact 雑談 / 歌枠 match is a better
 *      answer than a partially-matching game name, and it carries no count.
 *
 *   2. **Dedupe on the label, not just the value.** The curated slug `apex`
 *      and the classifier's free-form `Apex Legends` are the same category
 *      wearing two `?game=` values, so listing both rendered "Apex Legends"
 *      twice — once with 3,811 streams and once with no count at all. The
 *      curated entry wins (its `?game=apex` matches the free-form name too,
 *      via the `curatedLabel` arm of `buildCategoryCondition`, so it is a
 *      superset) and absorbs the count. Same duplicate existed for VALORANT,
 *      Street Fighter 6, Minecraft and Splatoon.
 */
export function mergeCategoryHits(
  query: string,
  games: ReadonlyArray<{ label: string; count: number }>,
  limit: number,
): CategoryHit[] {
  const out: CategoryHit[] = [];
  const byValue = new Map<string, CategoryHit>();
  const byLabel = new Map<string, CategoryHit>();

  for (const c of suggestCategories(query)) {
    const value = normalize(c.value);
    if (byValue.has(value)) continue;
    const hit: CategoryHit = { ...c, count: 0 };
    byValue.set(value, hit);
    const label = normalize(c.label);
    if (!byLabel.has(label)) byLabel.set(label, hit);
    out.push(hit);
  }

  for (const g of games) {
    const label = g.label?.trim();
    if (!label) continue;
    const key = normalize(label);
    const existing = byLabel.get(key) ?? byValue.get(key);
    if (existing) {
      existing.count += g.count;
      continue;
    }
    const hit: CategoryHit = { value: label, label, kind: 'game', count: g.count };
    byValue.set(key, hit);
    byLabel.set(key, hit);
    out.push(hit);
  }

  return out.slice(0, limit);
}
