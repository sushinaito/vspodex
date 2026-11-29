/**
 * Parse a clip video's description for the two things every licensed 切り抜き
 * is required to carry: the source stream's URL and the agency-issued
 * 許諾番号 (permission number).
 *
 * VSpo's guideline (https://vspo.jp/guide) states it directly:
 *
 *   転載動画には、元となった動画・配信のURLと、当プロジェクトが付与する
 *   許諾番号を概要欄に必ずご記載ください。
 *
 * That requirement is the backbone of the whole clips feature:
 *
 *   - **Attribution is deterministic.** The source URL yields a video id we
 *     join straight against `stream.platform_video_id`. No LLM, no fuzzy
 *     title matching, no Gemini budget.
 *   - **Verification is deterministic.** A channel is a licensed clipper iff
 *     its recent uploads carry both. That same check, re-run on every poll,
 *     is how we notice a licence lapsing.
 *
 * ─── On the 許諾番号 format ────────────────────────────────────────────────
 *
 * No agency publishes it. `vspo.jp/guide` says only that approved channels
 * "receive a permission number". So the patterns below are *empirical* and
 * deliberately loose, and the module is built so a wrong guess degrades
 * gracefully rather than silently dropping every clip:
 *
 *   - `LICENSE_PATTERNS` is a registry keyed by agency, not a hardcoded
 *     regex. Adding Nijisanji/Hololive later is a data change.
 *   - `parseClipDescription` reports `licenseNumber: null` without failing.
 *     A clip with a source link but no recognised licence number is still
 *     ingestable — it just doesn't get to claim `licensed: true`, and the
 *     admin review queue is where that gets adjudicated.
 *
 * Phase 0 of the rollout dumps ~50 real descriptions and tightens these.
 * Until then, treat `licensed` as a strong hint, not a verdict.
 */

interface ClipLicenseMatch {
  /** The literal matched token, e.g. "VSP-12345". Null when nothing matched. */
  licenseNumber: string | null;
  /** Which registry entry matched. Null when licenseNumber is null. */
  agency: string | null;
}

export interface ClipSource {
  platform: 'youtube' | 'twitch';
  videoId: string;
}

interface ParsedClipDescription extends ClipLicenseMatch {
  /**
   * Source video id, paired with its platform so IDs cannot cross-match.
   */
  sourceVideoId: string | null;
  sourcePlatform: ClipSource['platform'] | null;
  /** True when BOTH a licence number and a source link were found. */
  licensed: boolean;
}

/**
 * Agency 許諾番号 patterns, most specific first.
 *
 * Each entry's regex must capture the full number token in group 1. Keep
 * these anchored on a distinctive prefix or an explicit 許諾番号 label —
 * a bare `\d{4,}` would match view counts, dates and timestamps.
 */
const LICENSE_PATTERNS: ReadonlyArray<{ agency: string; pattern: RegExp }> = [
  // Labelled form: "許諾番号: XXXX" / "許諾番号　XXXX" / "許諾№ XXXX".
  // Agency-agnostic and by far the most reliable shape, so it goes first.
  // The label itself is the anchor, so the value can be anything non-space.
  // Clippers also bracket the label ("【許諾番号】\nXXXX") or the number
  // ("許諾番号「XXXX」"); the value must still start alphanumeric, so a
  // bracketed placeholder such as 「申請中」 never reads as a licence.
  // The value must also contain a digit: when the section is left blank the
  // pattern runs on into the next 【header】 or URL ("Twitter", "https").
  // Each optional separator owns the whitespace before it, so no two `\s*`
  // runs can split the same spaces: adjacent ones backtracked as O(n^4) on a
  // long blank run, and descriptions are uploader-controlled. An opening
  // bracket must sit on the label's line: on a later line it starts the next
  // section's 【heading】, which can begin with digits ("【2026年まとめ】").
  {
    agency: 'labelled',
    pattern: /許諾(?:番号|№|No\.?)(?:\s*[】」』\])）])?(?:\s*[:：])?(?:[^\S\r\n]*[「『【\[(（])?\s*((?=[A-Za-z\-_]{0,31}\d)[A-Za-z0-9][A-Za-z0-9\-_]{2,31})/,
  },
  // English-labelled variant seen on EN clip channels.
  {
    agency: 'labelled',
    pattern: /(?:permission|licen[cs]e)\s*(?:number|no\.?|#)\s*[:：]?\s*([A-Za-z0-9][A-Za-z0-9\-_]{2,31})/i,
  },
  // VSpo-style prefixed token standing alone, e.g. "VSPO-0123" / "VSP_0123".
  // Loose on the separator because clippers retype these by hand.
  {
    agency: 'vspo',
    pattern: /\b(VSPO?[\-_ ]?\d{3,8})\b/i,
  },
];

/** youtu.be/<id> and youtube.com/watch?v=<id> / /live/<id> / /shorts/<id>. */
const SOURCE_URL_PATTERNS: readonly RegExp[] = [
  /youtu\.be\/([A-Za-z0-9_-]{11})/,
  /youtube\.com\/watch\?(?:[^\s]*&)?v=([A-Za-z0-9_-]{11})/,
  /youtube\.com\/live\/([A-Za-z0-9_-]{11})/,
  /youtube\.com\/shorts\/([A-Za-z0-9_-]{11})/,
  /youtube\.com\/embed\/([A-Za-z0-9_-]{11})/,
];

// Exact Twitch VOD paths only; profiles and clips are not source VODs.
const TWITCH_VOD_URL = /(?:^|[\s(<:：「『【])(?:https?:\/\/)?(?:(?:www|m)\.)?twitch\.tv\/videos\/([1-9]\d{0,19})(?=$|[\s?&#/)>」』】、。，])/i;

/** First supported source in document order, regardless of platform. */
export function extractClipSource(text: string | null | undefined): ClipSource | null {
  if (!text) return null;
  let best: (ClipSource & { index: number }) | null = null;
  for (const pattern of SOURCE_URL_PATTERNS) {
    const match = pattern.exec(text);
    if (match?.[1] && (!best || match.index < best.index)) {
      best = { platform: 'youtube', videoId: match[1], index: match.index };
    }
  }
  const twitch = TWITCH_VOD_URL.exec(text);
  if (twitch?.[1] && (!best || twitch.index < best.index)) {
    best = { platform: 'twitch', videoId: twitch[1], index: twitch.index };
  }
  return best ? { platform: best.platform, videoId: best.videoId } : null;
}

/**
 * Extract the 許諾番号, if any.
 *
 * Exported separately from `parseClipDescription` so the Phase 0 discovery
 * probe can run it across a raw corpus and measure hit rate per pattern.
 */
export function extractLicenseNumber(text: string | null | undefined): ClipLicenseMatch {
  if (!text) return { licenseNumber: null, agency: null };
  for (const { agency, pattern } of LICENSE_PATTERNS) {
    const m = pattern.exec(text);
    const captured = m?.[1]?.trim();
    if (captured) return { licenseNumber: captured, agency };
  }
  return { licenseNumber: null, agency: null };
}

/**
 * Extract the source stream's YouTube video id.
 *
 * Returns the FIRST match in document order. Clip descriptions conventionally
 * lead with the source link and follow it with the clipper's own socials,
 * other clips, and the talent's channel — so "first" is the right heuristic
 * and "last" or "most frequent" would both be wrong.
 *
 * Note this cannot distinguish the source stream from any other video link
 * that happens to appear earlier. The ingest pipeline's join against
 * `stream.platform_video_id` is the real filter: a link to the clipper's own
 * previous clip simply won't be in the roster's stream table.
 */
export function extractSourceVideoId(text: string | null | undefined): string | null {
  if (!text) return null;
  let best: { id: string; index: number } | null = null;
  for (const pattern of SOURCE_URL_PATTERNS) {
    const m = pattern.exec(text);
    if (!m || m.index === undefined || !m[1]) continue;
    if (!best || m.index < best.index) best = { id: m[1], index: m.index };
  }
  return best?.id ?? null;
}

/** Parse both halves of the licence requirement out of one description. */
export function parseClipDescription(
  description: string | null | undefined,
): ParsedClipDescription {
  const license = extractLicenseNumber(description);
  const source = extractClipSource(description);
  return {
    ...license,
    sourceVideoId: source?.videoId ?? null,
    sourcePlatform: source?.platform ?? null,
    licensed: Boolean(license.licenseNumber && source),
  };
}

/**
 * Decide whether a candidate channel looks like a licensed clipper, given a
 * sample of its recent upload descriptions.
 *
 * Used in two places: the discovery sweep (should this candidate enter the
 * review queue?) and the ongoing poll (has this channel's licence lapsed?).
 *
 * `minRatio` defaults to 0.4 rather than something stricter because clip
 * channels legitimately mix in non-clip uploads — announcements, shorts
 * compilations, the occasional original video. Demanding a majority would
 * reject real clippers; demanding one match would accept anyone who ever
 * linked a stream.
 */
export function assessClipChannel(
  descriptions: ReadonlyArray<string | null | undefined>,
  options: { minRatio?: number; minSamples?: number } = {},
): {
  licensed: boolean;
  licensedCount: number;
  sampleCount: number;
  licenseNumber: string | null;
  agency: string | null;
} {
  const minRatio = options.minRatio ?? 0.4;
  const minSamples = options.minSamples ?? 3;

  let licensedCount = 0;
  let licenseNumber: string | null = null;
  let agency: string | null = null;

  for (const d of descriptions) {
    const parsed = parseClipDescription(d);
    if (!parsed.licensed) continue;
    licensedCount += 1;
    // Keep the first licence number seen — they should all agree, and the
    // newest upload comes first in an uploads-playlist walk.
    if (!licenseNumber) {
      licenseNumber = parsed.licenseNumber;
      agency = parsed.agency;
    }
  }

  const sampleCount = descriptions.length;
  const licensed =
    sampleCount >= minSamples && licensedCount / sampleCount >= minRatio;

  return { licensed, licensedCount, sampleCount, licenseNumber, agency };
}
