/**
 * Pure helpers for detecting collab events from stream titles. No DB access —
 * the hashtag-extraction and "is this tag specific enough" logic lives here
 * so it's unit-testable. The DB-aware "create or join an event" half lives
 * in group-events.ts.
 */
import { TOPIC_TITLE_RULES, gameCanonicalKey, isKnownGameName, normalizeGameCanonical } from './topic';

/**
 * Tags this short are almost always platform/category labels, not event ids.
 * Real events have multi-character anchors (ぶいすぽわんにゃんバトル, RAGE, etc).
 */
const MIN_TAG_LENGTH = 4;

/**
 * Generic hashtags that DO show up frequently across unrelated streams. Keep
 * this list tight — false negatives (real event tags excluded) are worse than
 * false positives (generic tags promoted to events). The candidate query in
 * group-events.ts also requires ≥2 streams from DIFFERENT channels, so a
 * common-but-singleton tag won't actually create an event even if it slips
 * through this filter.
 *
 * Game/category tags are NOT enumerated here — they're caught by the
 * TOPIC_TITLE_RULES regex check below, which keeps a single source of truth
 * with the topic classifier in topic.ts.
 */
const GENERIC_TAGS = new Set([
  // English / global
  'live', 'shorts', 'short', 'streaming', 'stream', 'gaming', 'gameplay',
  'vtuber', 'vtube', 'cover', 'mv', 'original', 'music', 'song', 'karaoke',
  'twitch', 'youtube', 'pov',
  // Japanese
  '配信', '雑談', 'ライブ', '歌', '歌枠', 'うた枠', 'カラオケ', 'ゲーム実況',
  // Org names — these often appear as hashtags but aren't event-specific.
  // Even when they DO indicate "this org is doing something", the actual
  // event tag will appear alongside them and will get picked up.
  'ぶいすぽ', 'ぶいすぽっ', 'vspo', 'vspoen', 'hololive', 'ホロライブ',
  'にじさんじ', 'nijisanji',
  // Common ASCII game tags NOT covered by topic.ts (which already catches
  // apex/valorant/splatoon/sf6/minecraft/r6/karaoke). Channels frequently
  // tag these even though they're broad-category, not event-specific.
  'fortnite', 'overwatch', 'overwatch2', 'lol', 'dbd', 'fps',
  'amongus', 'mahjong', '雀魂', 'pubg', 'csgo', 'cs2',
]);

/**
 * Extract all hashtags from a stream title that look like they could anchor
 * a collab event. Returns canonical (case-folded for ASCII, untouched for
 * non-ASCII) tags with the # prefix stripped.
 *
 * Handles:
 *   - Half-width #  and full-width ＃
 *   - Tags terminated by whitespace, punctuation, or end-of-string
 *   - Japanese letters (Hiragana, Katakana, CJK Han), Latin letters, digits,
 *     plus a small set of in-tag punctuation (_ - .) used in real-world tags
 *
 * Filters:
 *   - Length < MIN_TAG_LENGTH
 *   - Member of GENERIC_TAGS (case-insensitive for ASCII tags)
 *   - All-numeric (e.g. "#100", "#2026")
 */
export function extractEventTags(title: string): string[] {
  if (!title) return [];
  const out: string[] = [];
  // Pattern: # or ＃, then run of letters/digits/_-. — no whitespace, no other punctuation.
  // \p{L} covers Latin + JP letters, \p{N} digits.
  const re = /[#＃]([\p{L}\p{N}_\-.]+)/gu;
  let m: RegExpExecArray | null;
  while ((m = re.exec(title)) !== null) {
    const tag = m[1];
    // m[1] is the capture group of a regex that REQUIRES at least one
    // character; defensive guard satisfies strict typing.
    if (!tag || !isLikelyEventTag(tag)) continue;
    out.push(tag);
  }
  return out;
}

export function isLikelyEventTag(tag: string): boolean {
  if (tag.length < MIN_TAG_LENGTH) return false;
  if (/^\d+$/.test(tag)) return false;
  // GENERIC_TAGS is matched case-insensitively for ASCII; JP entries are
  // already case-irrelevant (no case in CJK), so toLowerCase() is a no-op.
  if (GENERIC_TAGS.has(tag.toLowerCase())) return false;
  // Game/category names — anything topic.ts would classify as a known game
  // is a content tag, not an event tag. Keeps the two sides in lockstep:
  // adding a new topic slug auto-protects its hashtag from forming events.
  for (const rule of TOPIC_TITLE_RULES) {
    if (rule.pattern.test(tag)) return false;
  }
  return true;
}

/**
 * Org / brand names that must NEVER anchor an event, even inside brackets.
 * Bracket org-branding (【VSPO! EN】, 【ぶいすぽっ！】) appears in nearly every
 * title in the corpus and looks structurally identical to a real event label
 * like 【VCR RUST】. Without this an org tag would form an event spanning the
 * whole roster where no single channel dominates — invisible to the
 * host-dominance ceiling by construction. Matched against the NORMALIZED key.
 */
const ORG_EVENT_LABELS = new Set([
  'vspo', 'vspoen', 'vspojp', 'ぶいすぽ', 'ぶいすぽっ', 'ぶいすぽっ',
  'hololive', 'ホロライブ', 'にじさんじ', 'nijisanji', 'holostars', 'noripro',
  'のりプロ', 'vshojo', 'ぶいすぽgp',
]);

/**
 * Event-TYPE words that are too generic to be an event identity on their own.
 * "大会" / "杯" / "リーグ" distinguish a competitive framing but not WHICH
 * event — a real anchor pairs them with a name ("しゃるる杯", "VCR RUST"). When
 * these are the ONLY thing left after stripping the game, reject. Matched as a
 * whole normalized key.
 */
const GENERIC_EVENT_WORDS = new Set([
  '大会', '杯', 'カップ', 'cup', 'リーグ', 'league', 'スクリム', 'scrim',
  'カスタム', 'custom', 'コラボ', 'collab', '記念', '企画',
]);

/**
 * Localized full names of topic games whose topic rule matches only part of
 * the name (with a version number where the game has one), plus マインクラフト
 * (the rule knows only マイクラ). Stripped before the topic rules in
 * bracketLabelToEventKey.
 */
const FULL_GAME_NAMES = /APEX\s*LEGENDS|エーペックス\s*[・･]?\s*レジェンズ|スプラトゥーン(?:\s*[0-9０-９]+)?|レインボーシックス\s*[・･]?\s*シージ|ストリートファイター(?:\s*[0-9０-９]+)?|マインクラフト/giu;

/** Minimum length of a normalized bracket-derived event key. */
const MIN_BRACKET_KEY_LENGTH = 3;

/**
 * Bracket pairs VTuber titles use to frame the stream's headline label:
 * 【…】 〖…〗 「…」 『…』 ◤…◢ ［…］. The content is where a game tag OR an
 * event label lives (【APEX】 vs 【VCR RUST】), so it's the right place to look
 * for a bracketed event anchor that never appears as a #hashtag.
 */
const BRACKET_RE = /[【〖「『［]([^】〗」』］]+)[】〗」』］]|◤([^◢]+)◢/gu;

/** Raw (untrimmed-of-inner-content) bracket labels found in a title. */
export function extractBracketLabels(title: string): string[] {
  if (!title) return [];
  const out: string[] = [];
  let m: RegExpExecArray | null;
  BRACKET_RE.lastIndex = 0;
  while ((m = BRACKET_RE.exec(title)) !== null) {
    const raw = (m[1] ?? m[2] ?? '').trim();
    if (raw) out.push(raw);
  }
  return out;
}

/**
 * Fold a label to a stable matching key: lowercase, drop a leading 第N回
 * ordinal and any run of spaces/punctuation, keep only alphanumerics + CJK,
 * then drop a trailing season/round digit run so "VCR RUST", "VCR:Rust" and
 * "VCR RUST3" all collapse to "vcrrust" (and "vcr" once the game is stripped).
 */
export function normalizeEventLabel(label: string): string {
  return label
    .toLowerCase()
    .replace(/第\s*\d+\s*回/g, ' ')
    .replace(/[^0-9a-z぀-ヿ㐀-鿿豈-﫿]/g, '')
    .replace(/\d+$/, '');
}

/**
 * Turn a raw bracket label into a normalized EVENT key, or null when the label
 * is just a game tag / generic / org branding rather than a real event anchor.
 *
 * The game is stripped FIRST — both via the topic rules (handles short forms
 * like 【APEX】) and via the stream's own classified `gameCanonical` (handles
 * games with no topic rule, e.g. Rust). What remains is the distinguishing
 * event name: 【VCR RUST】 (game Rust) → "vcr"; 【Rust】 → "" → null;
 * 【APEX】 → "" → null; 【VALORANT大会】 → "大会" → null (generic-word only).
 *
 * The residual must be a real name, so an event-type word alone ("大会") is
 * rejected — a genuine anchor carries a distinguishing token ("しゃるる杯").
 */
export function bracketLabelToEventKey(
  rawLabel: string,
  gameCanonical: string | null,
): string | null {
  // The label is only a game's name: a game we know (checked without the
  // stream's own game, so unclassified streams and peers agree), or the
  // stream's game under any spelling we fold ("PUBG" is "PUBG: Battlegrounds").
  if (isKnownGameName(rawLabel)) return null;
  const game = normalizeGameCanonical(gameCanonical);
  if (game && gameCanonicalKey(normalizeGameCanonical(rawLabel) ?? '') === gameCanonicalKey(game)) return null;
  let residual = rawLabel;
  // Full game names go before the topic rules: a rule for part of one
  // ("APEX" in "APEX LEGENDS", "スプラ" in "スプラトゥーン") would leave the
  // rest ("legends", "トゥーン") as the key.
  if (gameCanonical && gameCanonical.trim()) {
    const escaped = gameCanonical.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    residual = residual.replace(new RegExp(escaped, 'giu'), ' ');
  }
  residual = residual.replace(FULL_GAME_NAMES, ' ');
  for (const rule of TOPIC_TITLE_RULES) {
    residual = residual.replace(new RegExp(rule.pattern.source, 'giu'), ' ');
  }
  const key = normalizeEventLabel(residual);
  if (key.length < MIN_BRACKET_KEY_LENGTH) return null;
  if (/^\d+$/.test(key)) return null;
  if (ORG_EVENT_LABELS.has(key)) return null;
  if (GENERIC_EVENT_WORDS.has(key)) return null;
  return key;
}

/**
 * True if `label` occurs as a literal substring of any of `texts`, comparing
 * after folding case + all whitespace. This is the hallucination filter for
 * an LLM-proposed `eventName`: unlike collaborator NAMES (which are routinely
 * JP→romaji transliterations and can't be text-matched), a real event label
 * appears verbatim in the title/description by construction — so a proposed
 * label that isn't actually written was invented, and is rejected.
 */
export function labelAppearsVerbatim(
  label: string,
  ...texts: Array<string | null | undefined>
): boolean {
  const folded = label.toLowerCase().replace(/\s+/g, '');
  if (!folded) return false;
  return texts.some((t) => !!t && t.toLowerCase().replace(/\s+/g, '').includes(folded));
}

/**
 * Build a stable, URL-safe slug from an event tag plus a date anchor. Two
 * events with the same tag but in different months would collide on event_tag
 * uniqueness — that's fine, we treat reused hashtags a year apart as the
 * same event by default. The date anchor here is just for the slug, not for
 * uniqueness.
 *
 * Examples:
 *   ("ぶいすぽわんにゃんバトル", 2026-05-09) → "buisupowannyanbatoru-2026-05"
 *   ("RAGEPartyAnimals", 2026-05-09)         → "rage-party-animals-2026-05"
 *
 * For non-ASCII tags we don't transliterate — we just hash a short prefix.
 * Slug uniqueness is enforced at the DB level; if two different tags happen
 * to slugify the same way the inserter retries with a numeric suffix.
 */
export function buildEventSlug(eventTag: string, anchor: Date): string {
  const yyyy = anchor.getUTCFullYear().toString();
  const mm = String(anchor.getUTCMonth() + 1).padStart(2, '0');
  const datePart = `${yyyy}-${mm}`;

  const ascii = eventTag.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (ascii.length >= 4) {
    return `${ascii}-${datePart}`;
  }
  // Non-ASCII anchor — fall back to a short FNV hash of the original tag so
  // the slug stays opaque but stable.
  const hash = fnv1a32(eventTag).toString(16).padStart(8, '0').slice(0, 8);
  return `event-${hash}-${datePart}`;
}

function fnv1a32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}
