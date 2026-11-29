/**
 * Filters applied to candidate collaborator raw_names BEFORE they hit the
 * trigram matcher in link-collaborators.ts. Two categories:
 *
 * 1. **Stopwords**: Japanese common words the LLM (and the URL/handle
 *    extractor) sometimes lifts as if they were proper names. e.g. `ふるぱ`
 *    (= "full party"), `先輩方` (= "seniors-plural"), scrim team tokens like
 *    `CC` / `LTK`. None of these are people. They land as `?`-matched
 *    pending rows and clog the review queue.
 *
 * 2. **Credit-block handles**: a fixed roster of illustrator / Live2D rigger
 *    / song-credit / animation handles that recur verbatim in many
 *    descriptions (every VSpoEN talent's footer credits the same mama /
 *    papa / OP song / animator). They aren't stream collaborators — they're
 *    permanent credit-block entries — but the LLM has no signal to tell
 *    them apart from real `@-mention` collaborators.
 *
 * The filter is intentionally conservative: it errors on the side of
 * dropping known false-positives, not on guessing borderline cases. A name
 * that *might* be a credit OR a collab still flows through to the matcher.
 *
 * Source: 2026-05-25 audit of the last 7 days of streams found 12 credit-
 * block false positives across 4 streams and 3 stopword false positives.
 * See docs/research/ or the audit report in the PR description.
 */

import { normalizeForMatch } from '@tsukimi/db';

/**
 * Strip leading `@`, normalize, lowercase. Mirrors the prep
 * link-collaborators.ts does so the filter matches against the same shape
 * the matcher would see.
 */
function canonicalize(rawName: string): string {
  const trimmed = rawName.startsWith('@') ? rawName.slice(1) : rawName;
  return normalizeForMatch(trimmed).toLowerCase();
}

/**
 * Names that are NOT people. Anything that canonicalizes to one of these is
 * dropped before the trigram matcher runs.
 *
 * Maintenance: add entries when an audit surfaces a new false-positive
 * pattern. Don't add roster names here — those should be added/excluded via
 * the channel.aliases mechanism instead.
 */
const STOPWORD_NAMES: ReadonlySet<string> = new Set([
  // Group / multiplayer terms misread as names.
  'ふるぱ', // full party (a 4-stack); appears in titles like "深夜のわいわいふるぱ".
  'みんな', // "everyone"
  'みなさん', // "all of you"
  'みな', // "all"
  '皆', // kanji "all"
  '皆さん',
  // Honorifics / role nouns the LLM occasionally extracts as proper names.
  '先輩',
  '先輩方',
  '後輩',
  '同期',
  // Scrim / tournament team tokens that look like collaborator handles.
  'cc', // commonly an opposing team in LTK / LoL scrim titles ("vs CC #LTK").
  'ltk', // tournament tag.
  'cr', // Crazy Raccoon as a bare token (the prefix "CR." on a member name
  //       like "CR.VanilLa" is fine — that resolves cleanly).
  'core',
  'masters',
]);

/**
 * Handles that show up as credit-block credits (illustrator, Live2D rigger,
 * OP song, animation) across many descriptions. They are NEVER stream
 * collaborators.
 *
 * Stored without the leading `@` and lowercased.
 */
const CREDIT_BLOCK_HANDLES: ReadonlySet<string> = new Set([
  // VSpo / VSpoEN credit block (recurring in Juno, Riko, Remia, Moka, etc).
  'neko_pushio', // character designer "mama"
  'shirasawakazane', // Live2D rigger "papa" (also 白沢飾音)
  'dsmile9', // illustrator
  'dsmile', // alt form
  'fcjpacleb', // OP song
  'catnaps16', // OP song feat. artist
  '8bitfrog', // OP/ED animation
  'toge612', // illustrator "あもぷぃ"
]);

interface CollaboratorFilterOpts {
  /** Custom additions for tests / specific tunings. Optional. */
  extraStopwords?: ReadonlySet<string>;
  extraCreditBlock?: ReadonlySet<string>;
}

/**
 * Returns true when the raw_name should be dropped (never recorded as a
 * stream_collaborator row).
 *
 * Call this in the verifier path BEFORE any DB lookup so we don't spend a
 * trigram query on a name we know is noise.
 */
export function shouldDropCollaboratorName(
  rawName: string,
  opts: CollaboratorFilterOpts = {},
): boolean {
  const canonical = canonicalize(rawName);
  if (!canonical) return true; // empty after normalize — useless

  if (STOPWORD_NAMES.has(canonical)) return true;
  if (opts.extraStopwords?.has(canonical)) return true;

  if (CREDIT_BLOCK_HANDLES.has(canonical)) return true;
  if (opts.extraCreditBlock?.has(canonical)) return true;

  return false;
}

/**
 * Returns true when the raw_name appears to be one of the host channel's
 * own platform handles. Called separately from {@link shouldDropCollaboratorName}
 * because it needs the host's handle set (DB-fetched per stream) which the
 * pure filter above doesn't have.
 *
 * Comparison is on the cleaned/lowercased form of both sides.
 */
export function isHostOwnHandle(
  rawName: string,
  hostPlatformHandles: ReadonlySet<string>,
): boolean {
  const canonical = canonicalize(rawName);
  if (!canonical) return false;
  return hostPlatformHandles.has(canonical);
}

/**
 * Pair-precedent gate for the EXTERNAL auto-approve lane.
 *
 * External-streamer aliases have no curation trail — they're free-form
 * text on a row anyone may have edited — yet a substring hit on one
 * scores 1.0 and (combined with high LLM confidence) auto-approves
 * forever. One wrong alias silently misattributes every future mention:
 * "とおこ" stored as an alias of 戌亥とこ (whose kana is とこ) approved a
 * different streamer's name onto her chip on 2026-06-11.
 *
 * The gate: an external-lane match may auto-approve ONLY when an admin
 * has previously approved the SAME (normalized raw_name → same
 * external_streamer) pairing on any stream. First-ever pairings always
 * land pending for human eyes; once approved once, recurring legit
 * externals (Kamito, k4sen, …) keep auto-flowing. Roster-lane matches
 * are unaffected — roster aliases are seed-time curated.
 *
 * Comparison uses the same canonicalize() the rest of this module uses,
 * so "とおこちゃん" inherits a precedent set by "とおこ" (honorific
 * stripped) but "戌亥とこ"'s precedent never covers "とおこ".
 */
export function hasApprovedPairPrecedent(
  approvedRawNames: readonly string[],
  rawName: string,
): boolean {
  const canonical = canonicalize(rawName);
  if (!canonical) return false;
  return approvedRawNames.some((prior) => canonicalize(prior) === canonical);
}

/** Hiragana, katakana, or CJK ideographs — the scripts a JP name is written in. */
const CJK_SCRIPT = /[぀-ゟ゠-ヿ一-鿿]/u;

/**
 * Auto-approve gate for LLM-extracted names written in Japanese script.
 *
 * The classifier's "Known external streamers" rule asks it to re-spell a
 * matched name using one of that entry's stored alias forms. When it cannot
 * resolve a name it sometimes satisfies that instruction by picking a
 * *different* entry's form — emitting a name that appears nowhere in the
 * source text. 2026-07-28: a description reading "べにせんぱいが先生して
 * くれます" produced rawName "うるか", which hit an exact alias on CR uruka's
 * external row, scored 1.0, and auto-approved onto the stream — while the
 * real collaborator (八雲べに) was never recorded at all. An audit of that
 * one external row found 38 such rows spanning both flash-lite generations.
 *
 * The gate: a rawName written in kana/kanji must actually OCCUR in the
 * title+description to qualify for auto-approve. A JP-script name has no
 * transliteration excuse — if the model read it off the text, the text
 * contains it.
 *
 * Romaji / Latin names are EXEMPT and always return true. Roughly 41% of
 * legitimate approved collabs are JP→romaji renderings ("うるか" in the title
 * emitted as "uruka"), so a blanket presence check would break the common
 * case. That asymmetry is the whole point: this catches the failure mode
 * without touching the one it would otherwise collide with.
 *
 * Only the rawName is honorific-stripped (via {@link canonicalize}); the
 * haystack is compared raw. Stripping the *stem* is what makes containment
 * work — text "べにせんぱい" contains the stem "べに" as a plain substring, so
 * a rawName of "べにせんぱい" or "べに" both find support.
 *
 * NOTE: this gates AUTO-APPROVAL only — it never drops the row. An
 * unsupported name still lands `pending` for a human, because the model is
 * occasionally right for reasons the text doesn't show (it also sees the
 * thumbnail). Compare {@link shouldDropCollaboratorName}, which does drop.
 */
export function hasTextualSupport(rawName: string, haystack: string): boolean {
  const canonical = canonicalize(rawName);
  if (!canonical) return false;
  // Latin-script names are transliterations by definition — exempt.
  if (!CJK_SCRIPT.test(canonical)) return true;
  return haystack.toLowerCase().includes(canonical.toLowerCase());
}
