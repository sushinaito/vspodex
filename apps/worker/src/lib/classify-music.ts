/**
 * Title-based music classifier for stream archive backfill.
 *
 * Returns a `PerformanceType` + confidence score, or null if the title is
 * not music (or is a karaoke/utawaku stream we explicitly skip).
 *
 * Confidence:
 *   1.0  Bracketed form like 「【MV】」, 「【cover】」, 「【original】」 or
 *        unambiguous Japanese keyword (歌ってみた, オリジナル曲).
 *   0.7  Word-boundary form like " MV " or "music video".
 *   0.6  Generic "cover" — the most ambiguous bucket; admins should review.
 *
 * Karaoke / utawaku streams are intentionally excluded — per-song set-list
 * tracking is a separate problem and a karaoke stream classified as a
 * single performance is misleading.
 */
import type { PerformanceType } from '@tsukimi/db';

interface ClassifyResult {
  type: PerformanceType;
  score: number;
  reason: string;
}

/**
 * Patterns that exclude a title from classification entirely.
 * Order doesn't matter — any match disqualifies.
 *
 * Tuning history:
 *   - 2026-05 first round: 歌枠 / カラオケ / 歌っちゃう / karaoke / utawaku
 *   - 2026-05 after seed-music apply: added 感想会, reaction stream
 *   - 2026-05 after first review pass: codex audit found 14/84 utatte-mita
 *     false positives, all were stream-titles MENTIONING a cover (not the
 *     cover itself). Six new patterns below cover that case.
 */
const NEGATIVE_PATTERNS: RegExp[] = [
  /歌枠/,
  /カラオケ/i,
  /うた枠/,
  /歌っちゃう/,
  /\bkaraoke\b/i,
  /\butawaku\b/i,
  /感想会/,
  /\breaction\s+stream\b/i,
  // Talk-show / livestream / watch-along streams that mention an upcoming
  // or just-uploaded cover. Real cover videos premiered as livestreams
  // never have these tokens in their title — they're stream-format markers.
  /雑談/,         // chat stream ("zatsudan")
  /告知/,         // announcement
  /同時視聴/,     // watch-along ("simultaneous viewing")
  /watch\s*party/i,
  /夜ふかし/,     // late-night chat segment
  /記念日/,       // anniversary stream (sometimes mentions covers)
  // Verb phrases that distinguish announcement streams from the cover
  // upload itself. Stream titles say "歌ってみた投稿しました" / "あがるよ" /
  // "聴いてくれた？"; the cover video's own title never wraps the keyword
  // in a verb of release/posting/asking.
  /投稿しました/, // "I posted [it]" — announcement
  /出しました/,   // "I released [it]" — announcement
  /どうだった/,   // "how was it?" — past-tense audience question
  /どうでした/,   // "how was it (polite)?"
  /あがるよ/,     // "[the cover] is going up"
  /あがるらしい/, // "seems to be going up"
  /聴いてくれ/,   // "did you listen?" / "please listen"
  /聞いてくれ/,
  /突然.{0,3}(?:あげ|出し|投稿|公開)/, // "suddenly posted/released"
];

interface PositiveRule {
  type: PerformanceType;
  score: number;
  reason: string;
  pattern: RegExp;
}

/**
 * First match wins. High-confidence bracketed forms come first; then
 * specific JP keywords; then generic English word-boundary forms.
 *
 * "Original MV" → matches `original-bracket` first, classified as 'original'
 * (we treat the song-level fact as more important than the format).
 *
 * Score-tier rationale (calibrated against the 2026-05 review-pass audit):
 *   1.0  Bracketed forms — almost zero false positives.
 *   0.9  English "cover" word — 1/147 FP rate in the first apply round.
 *   0.85 utatte-mita JP keyword — 14/84 FP rate; surprisingly noisy because
 *        Japanese stream titles use 歌ってみた both for the cover itself
 *        AND for chat/announcement streams about a cover. Most of the FPs
 *        are caught by the negative patterns above; remaining ones stay
 *        in the admin-review tier.
 *   0.7  Generic English word-boundary tokens (\bMV\b, music video).
 */
const POSITIVE_RULES: PositiveRule[] = [
  // 1.0 — bracketed / unambiguous
  { type: 'cover_video', score: 1.0, reason: 'cover-bracket',     pattern: /【\s*cover\s*】/i },
  { type: 'original',    score: 1.0, reason: 'original-bracket',  pattern: /【\s*original(?:\s+song|\s+mv)?\s*】/i },
  { type: 'original',    score: 1.0, reason: 'original-jp',       pattern: /オリジナル(?:曲|ソング|楽曲)/ },
  { type: 'mv',          score: 1.0, reason: 'mv-bracket',        pattern: /【\s*(?:music\s+video|official\s+(?:mv|video)|mv)\s*】/i },

  // 0.9 — English "cover" word; FP rate <1% in first apply round
  { type: 'cover_video', score: 0.9, reason: 'cover-word',        pattern: /\b(?:cover(?:ed)?(?:\s+by)?)\b/i },

  // 0.85 — utatte-mita JP keyword; admin reviews remaining FPs
  { type: 'cover_video', score: 0.85, reason: 'cover-utatte-mita', pattern: /歌ってみた|うたってみた/ },

  // 0.7 — word-boundary English markers
  { type: 'mv',          score: 0.7, reason: 'mv-music-video',    pattern: /\bmusic\s+video\b/i },
  { type: 'mv',          score: 0.7, reason: 'mv-official-video', pattern: /\bofficial\s+(?:music\s+)?video\b/i },
  { type: 'mv',          score: 0.7, reason: 'mv-token',          pattern: /\bMV\b/ },
  { type: 'original',    score: 0.7, reason: 'original-song',     pattern: /\boriginal\s+song\b/i },
];

export function classifyMusicTitle(title: string): ClassifyResult | null {
  for (const r of NEGATIVE_PATTERNS) {
    if (r.test(title)) return null;
  }
  for (const r of POSITIVE_RULES) {
    if (r.pattern.test(title)) {
      return { type: r.type, score: r.score, reason: r.reason };
    }
  }
  return null;
}
