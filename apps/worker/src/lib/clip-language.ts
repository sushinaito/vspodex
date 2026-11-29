/**
 * Decide what language a clip is in, so the UI can filter JP clips into the
 * JP tab, EN into EN, and ZH into ZH.
 *
 * The authoritative unit is the **channel**, not the video: 切り抜き channels
 * are near-always monolingual, so a per-channel majority vote is both cheaper
 * and more accurate than trusting any single title. `detectClipLanguage`
 * classifies one video; `voteChannelLanguage` folds a channel's recent
 * uploads into the value the UI actually filters on. Per-video predictions
 * feed that vote and the audit columns; they are never viewer-facing.
 *
 * Four local evidence stages, deliberately no remote LLM:
 *
 *   1. Explicit language markers (`【中文字幕】`, `ENG SUB`, …) — the single
 *      highest-signal feature in clip titles.
 *   2. `snippet.defaultLanguage` — the uploader-declared language of the
 *      title and description. It rides a `videos.list` call we already make.
 *      `defaultAudioLanguage` is retained separately and never treated as the
 *      viewer language.
 *   3. Script heuristic over normalized title + description.
 *   4. A local compressed fastText model for ambiguous, kana-free Han text.
 *      Close model results abstain rather than forcing the wrong filter.
 *
 * ─── The trap ──────────────────────────────────────────────────────────────
 *
 * A *Chinese* clip of a *Japanese* talent contains kana — in the talent's
 * name. `【中文字幕】兎田ぺこら、伝説の一戦` is Chinese, but a naive
 * "contains kana → Japanese" rule calls it Japanese, and it would do so for a
 * large fraction of the ZH clip corpus, because ZH clippers overwhelmingly
 * clip JP talents. Three defences, in order of how much work they do:
 *
 *   - Markers are checked FIRST, on the untouched text. `中文字幕` outranks
 *     any amount of kana.
 *   - Before the script heuristic runs, `【…】` spans and every known talent
 *     alias are stripped. That is where both the marker and the name live.
 *   - Kana is scored as a RATIO of CJK script characters, not as presence.
 *     A name's worth of kana in an otherwise Han-script title falls below
 *     the threshold.
 *
 * And the channel-level vote absorbs whatever still slips through: one
 * misread title in five does not flip a channel or place one of its clips in
 * a different language tab.
 *
 * ─── Irreducible ambiguity ─────────────────────────────────────────────────
 *
 * Japanese kyūjitai overlap the traditional-Chinese character set (語 vs 语),
 * so a Japanese title written entirely in kanji — no kana at all — has no
 * signal distinguishing it from Chinese. The model resolves decisive cases
 * such as `日本語`; close cases such as `最強` remain unclassified and can
 * inherit a reviewed channel prior instead of being silently filed as Hant.
 */

import type { ClipLanguage, ClipLanguageSource } from '@tsukimi/db';

export const CLIP_LANGUAGE_CLASSIFIER_VERSION = 'clip-language-v4';
const DEFAULT_MIN_CHANNEL_SAMPLES = 3;

interface DetectLanguageInput {
  title: string;
  description?: string | null;
  /** BCP-47 language of the YouTube title and description. */
  defaultLanguage?: string | null;
  /**
   * BCP-47 language spoken in the default audio track. Deliberately not used
   * as the viewer language: translated clips routinely retain Japanese audio.
   */
  defaultAudioLanguage?: string | null;
  /**
   * Talent names/aliases to strip before script scoring — `channel.aliases`
   * and `external_streamer.aliases`. Without these, a JP talent's name inside
   * a Chinese title reads as Japanese.
   */
  aliases?: readonly string[];
}

export interface DetectLanguageResult {
  language: ClipLanguage | null;
  source: ClipLanguageSource;
  /** 0–1. Drives whether the channel vote trusts this sample. */
  confidence: number;
}

export interface LanguageModelPrediction {
  /** ISO 639-1-ish code returned by the model (`en`, `ja`, `ko`, `zh`, ...). */
  language: string;
  confidence: number;
}

type LanguageModelPredictor = (text: string) => Promise<readonly LanguageModelPrediction[]>;

/**
 * Clamp a confidence into the [0, 1] range that the `language_confidence`
 * CHECK constraints on clip_video and clip_channel enforce.
 *
 * fastText's softmax is not exactly bounded: the bundled model returns
 * values like 1.0000100135803223, and Postgres rejected ~36 clip_video
 * inserts a day on exactly that (`clip_video_language_confidence_check`).
 * Every write site runs through this — the model boundary AND the ingest
 * writes — so a future predictor cannot reintroduce the failure.
 *
 * NaN and ±Infinity become 0 (no evidence), never NULL and never 1: a
 * non-number can only come from a bug, and abstaining keeps it from skewing
 * the channel vote.
 */
export function clampConfidence(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

// ─────────────────────────────────────────────────────────────────────────────
// Stage 1 — explicit markers
// ─────────────────────────────────────────────────────────────────────────────
// Checked before anything else and weighted highest. A clipper who writes
// 「中文字幕」 has told us the answer; no amount of inference beats that.

const MARKERS: ReadonlyArray<{
  language: ClipLanguage | 'zh';
  patterns: readonly RegExp[];
}> = [
  {
    language: 'zh-Hant',
    patterns: [/\bCHT\b/i, /[【\[][^】\]]{0,40}繁中[^】\]]{0,40}[】\]]/],
  },
  {
    language: 'zh-Hans',
    patterns: [/\bCHS\b/i, /[【\[][^】\]]{0,40}(?:簡中|简中)[^】\]]{0,40}[】\]]/],
  },
  {
    language: 'zh',
    patterns: [
      /中文字幕/,
      /中字/,
      /熟肉/,
      /[【\[][^】\]]{0,40}中文[^】\]]{0,40}[】\]]/,
    ],
  },
  {
    language: 'ja',
    patterns: [/日本語字幕/, /日本語版/],
  },
  {
    language: 'en',
    patterns: [/\bENG?\s*SUBS?\b/i, /\bENGLISH\s+SUB(?:TITLE)?S?\b/i, /\[\s*EN\s*\]/i, /【\s*EN\s*】/i],
  },
  {
    language: 'ko',
    patterns: [/한국어\s*자막/, /\bKOR?\s*SUBS?\b/i],
  },
];

// ─────────────────────────────────────────────────────────────────────────────
// Stage 3 — script scoring
// ─────────────────────────────────────────────────────────────────────────────

const RE_HIRAGANA = /[぀-ゟ]/g;
const RE_KATAKANA = /[゠-ヿ]/g;
const RE_HANGUL = /[가-힯ᄀ-ᇿ㄰-㆏]/g;
const RE_HAN = /[一-鿿㐀-䶿]/g;
const RE_LATIN_LETTER = /[A-Za-z]/g;

/**
 * Minimum share of CJK script characters that must be kana before we call a
 * string Japanese.
 *
 * Tuned against the failure mode, not against JP text: a Chinese title
 * carrying one JP talent name ("兎田ぺこら" — 3 kana of ~15 CJK chars)
 * lands around 0.2, while genuine Japanese prose is dense with particles and
 * okurigana and sits far above it. 0.25 separates them with room to spare,
 * and the alias stripping usually removes the kana entirely before we get
 * here anyway.
 */
const KANA_RATIO_THRESHOLD = 0.25;

/**
 * Characters that exist ONLY in simplified or ONLY in traditional Chinese.
 *
 * Deliberately excludes merged forms — 后/後, 只/隻, 台/臺, 里/裡, 表/錶,
 * 松/鬆, 干/幹 — where the "simplified" glyph is also a legitimate
 * traditional character with its own meaning. Including those would score
 * ordinary traditional text as simplified.
 */
const SIMPLIFIED_ONLY =
  '简体国学会电现发实见观语说读时间这个们来对开关门问无为万与东车长马鸟龙岁号汉华记认识话谁请让结给经网视频辑双变边远过还进运达军农医务动势单卖买应众优传习级组织约练终经统绝续继';
const TRADITIONAL_ONLY =
  '簡體國學會電現發實見觀語說讀時間這個們來對開關門問無為萬與東車長馬鳥龍歲號漢華記認識話誰請讓結給經網視頻輯雙變邊遠過還進運達軍農醫務動勢單賣買應眾優傳習級組織約練終經統絕續繼';

const SIMPLIFIED_SET = new Set(SIMPLIFIED_ONLY);
const TRADITIONAL_SET = new Set(TRADITIONAL_ONLY);
const STRONG_CHINESE_SCRIPT_MIN_SIGNALS = 2;

function countMatches(text: string, re: RegExp): number {
  // The regexes are module-level with /g, so reset lastIndex before each use.
  re.lastIndex = 0;
  return text.match(re)?.length ?? 0;
}

/**
 * Strip the spans that carry a talent's name rather than the clip's language:
 * `【…】` / `『…』` / `「…」` bracket groups, and every supplied alias.
 *
 * Markers must already have been checked against the untouched text — this
 * removes them too, which is exactly why stage 2 runs first.
 */
export function stripNameSpans(text: string, aliases: readonly string[] = []): string {
  let out = text
    .replace(/【[^】]*】/g, ' ')
    .replace(/『[^』]*』/g, ' ')
    .replace(/「[^」]*」/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ');

  // Longest-first so "Tokoyami Towa" is removed before "Towa" can partially
  // match inside it and leave a fragment behind.
  const sorted = [...aliases].filter((a) => a && a.length >= 2).sort((a, b) => b.length - a.length);
  for (const alias of sorted) {
    out = out.split(alias).join(' ');
  }
  return out;
}

/** Map a BCP-47 tag to our enum. Returns 'zh' when the script is unspecified. */
export function mapBcp47(tag: string | null | undefined): ClipLanguage | 'zh' | null {
  if (!tag) return null;
  const t = tag.trim().toLowerCase();
  if (!t) return null;
  if (t === 'ja' || t.startsWith('ja-')) return 'ja';
  if (t === 'ko' || t.startsWith('ko-')) return 'ko';
  if (t === 'en' || t.startsWith('en-')) return 'en';
  if (t === 'zh' || t.startsWith('zh')) {
    if (/hant|tw|hk|mo/.test(t)) return 'zh-Hant';
    if (/hans|cn|sg/.test(t)) return 'zh-Hans';
    // Bare "zh" — the uploader told us Chinese but not which script. Let the
    // charset probe decide rather than guessing a default here.
    return 'zh';
  }
  return null;
}

function countChineseScriptSignals(text: string): { simplified: number; traditional: number } {
  let simplified = 0;
  let traditional = 0;
  for (const ch of text) {
    if (SIMPLIFIED_SET.has(ch)) simplified += 1;
    else if (TRADITIONAL_SET.has(ch)) traditional += 1;
  }
  return { simplified, traditional };
}

/** Traditional vs simplified by counting script-exclusive characters. */
export function detectChineseScript(text: string): 'zh-Hant' | 'zh-Hans' | null {
  const { simplified, traditional } = countChineseScriptSignals(text);
  if (simplified === 0 && traditional === 0) return null;
  if (simplified === traditional) return null;
  return simplified > traditional ? 'zh-Hans' : 'zh-Hant';
}

/** Classify one clip. */
export function detectClipLanguage(input: DetectLanguageInput): DetectLanguageResult {
  const title = (input.title ?? '').normalize('NFKC');
  const description = (input.description ?? '').normalize('NFKC');
  const full = `${title}\n${description}`;
  // Subtitle declarations are normally in the title or opening description.
  // Limiting this scan avoids treating copied credits, channel links, or
  // recommendations in a long footer as declarations about this clip.
  const markerText = `${title}\n${description.slice(0, 280)}`;

  // ── Stage 1 first: markers beat everything, including a metadata tag,
  // because a clipper who labels 【中文字幕】 is describing THIS video while
  // defaultLanguage is often a channel-wide default they set once.
  for (const { language, patterns } of MARKERS) {
    if (patterns.some((p) => p.test(markerText))) {
      if (language === 'zh') {
        const declared = mapBcp47(input.defaultLanguage);
        const declaredScript =
          declared === 'zh-Hant' || declared === 'zh-Hans' ? declared : null;
        const script = detectChineseScript(markerText) ?? declaredScript;
        return {
          language: script,
          source: 'heuristic',
          confidence: script ? 0.95 : 0,
        };
      }
      return { language, source: 'heuristic', confidence: 0.95 };
    }
  }

  const aliases = input.aliases ?? [];
  const stripped = stripNameSpans(full, aliases);
  const strippedTitle = stripNameSpans(title, aliases);

  // ── Stage 2: uploader-declared metadata.
  const declared = mapBcp47(input.defaultLanguage);
  if (declared && declared !== 'zh') {
    // Uploaders sometimes leave a channel-wide default on individual videos.
    // Only the title may challenge it: descriptions contain long Japanese
    // licence/source/BGM boilerplate that is unrelated to subtitle language.
    //
    // Japanese and Traditional Chinese share many glyphs. A Japanese title
    // with ordinary kana prose is therefore conclusive Japanese evidence even
    // when it contains several characters that differ from Simplified Chinese.
    const titleKana =
      countMatches(strippedTitle, RE_HIRAGANA) + countMatches(strippedTitle, RE_KATAKANA);
    const titleHan = countMatches(strippedTitle, RE_HAN);
    const titleCjkCharacters = titleKana + titleHan;
    const titleLooksJapanese =
      titleCjkCharacters > 0 && titleKana / titleCjkCharacters >= KANA_RATIO_THRESHOLD;
    if (declared === 'ja' && titleLooksJapanese) {
      return { language: declared, source: 'metadata', confidence: 0.9 };
    }

    const scriptSignals = countChineseScriptSignals(strippedTitle);
    const strongestScriptSignals = Math.max(
      scriptSignals.simplified,
      scriptSignals.traditional,
    );
    const strongChineseScript =
      strongestScriptSignals >= STRONG_CHINESE_SCRIPT_MIN_SIGNALS
        ? detectChineseScript(stripped)
        : null;
    if (strongChineseScript && strongChineseScript !== declared) {
      return {
        language: strongChineseScript,
        source: 'heuristic',
        // A Hant-looking, kana-free title can still be Japanese kanji. Keep a
        // ja conflict below the wrapper's certainty threshold so fastText
        // separates the two instead of treating shared glyphs as proof.
        confidence: declared === 'ja' ? 0.7 : 0.85,
      };
    }
    return { language: declared, source: 'metadata', confidence: 0.9 };
  }
  if (declared === 'zh') {
    const script = detectChineseScript(full);
    return {
      language: script,
      source: 'metadata',
      confidence: script ? 0.85 : 0,
    };
  }

  // ── Stage 3: script heuristic, on text with name spans removed.
  const hangul = countMatches(stripped, RE_HANGUL);
  if (hangul > 0) {
    return { language: 'ko', source: 'heuristic', confidence: 0.8 };
  }

  const kana = countMatches(stripped, RE_HIRAGANA) + countMatches(stripped, RE_KATAKANA);
  const han = countMatches(stripped, RE_HAN);
  const latin = countMatches(stripped, RE_LATIN_LETTER);
  const cjkCharacters = kana + han + hangul;

  if (cjkCharacters > 0 && kana / cjkCharacters >= KANA_RATIO_THRESHOLD) {
    return { language: 'ja', source: 'heuristic', confidence: 0.75 };
  }

  if (han > 0) {
    const script = detectChineseScript(stripped);
    if (script) return { language: script, source: 'heuristic', confidence: 0.7 };
    // Han with no script-exclusive characters and not enough kana to be
    // Japanese. Genuinely ambiguous — a short title of shared characters.
    // Low confidence so the channel vote discounts it.
    return { language: null, source: 'heuristic', confidence: 0.3 };
  }

  if (latin > 0) {
    return { language: 'en', source: 'heuristic', confidence: 0.6 };
  }

  return { language: 'other', source: 'heuristic', confidence: 0.1 };
}

const MODEL_MIN_CONFIDENCE = 0.65;
const MODEL_MIN_MARGIN = 0.2;

/**
 * Resolve the cases that script rules cannot: primarily short, kana-free text
 * shared by Japanese and Chinese. The predictor is injectable so callers can
 * use the local fastText model while tests exercise the decision policy.
 *
 * Low-confidence model output abstains instead of forcing a language. A wrong
 * filter result is worse than leaving one clip out of a language-specific tab.
 */
export async function detectClipLanguageWithModel(
  input: DetectLanguageInput,
  predictor: LanguageModelPredictor,
): Promise<DetectLanguageResult> {
  const heuristic = detectClipLanguage(input);
  const ambiguousHan =
    heuristic.source === 'heuristic' &&
    (heuristic.language === 'zh-Hant' || heuristic.language === 'zh-Hans') &&
    heuristic.confidence < 0.8;
  if (heuristic.confidence >= 0.5 && !ambiguousHan) return heuristic;

  const title = (input.title ?? '').normalize('NFKC');
  const description = (input.description ?? '').normalize('NFKC').slice(0, 280);
  const text = stripNameSpans(`${title}\n${description}`, input.aliases ?? []).trim();
  if (!text) return { language: null, source: 'model', confidence: 0 };

  let predictions: LanguageModelPrediction[];
  try {
    // Clamp at the point predictions enter the decision policy so an
    // injected predictor is held to the same [0, 1] contract as the bundled
    // model — the value below flows straight into the DB write.
    predictions = [...(await predictor(text))]
      .map((p) => ({ language: p.language, confidence: clampConfidence(p.confidence) }))
      .sort((a, b) => b.confidence - a.confidence);
  } catch {
    return { language: null, source: 'model', confidence: 0 };
  }
  const first = predictions[0];
  const second = predictions[1];
  if (
    !first ||
    first.confidence < MODEL_MIN_CONFIDENCE ||
    first.confidence - (second?.confidence ?? 0) < MODEL_MIN_MARGIN
  ) {
    return {
      language: null,
      source: 'model',
      confidence: first?.confidence ?? 0,
    };
  }

  const code = first.language.toLowerCase();
  if (code === 'en' || code === 'ja' || code === 'ko') {
    return {
      language: code,
      source: 'model',
      confidence: first.confidence,
    };
  }

  if (code === 'zh' || code === 'yue' || code === 'wuu') {
    const script = detectChineseScript(text);
    return {
      language: script,
      source: 'model',
      confidence: script ? first.confidence : 0,
    };
  }

  return {
    language: 'other',
    source: 'model',
    confidence: first.confidence,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Channel-level vote
// ─────────────────────────────────────────────────────────────────────────────

interface ChannelLanguageVote {
  language: ClipLanguage | null;
  source: ClipLanguageSource | null;
  /** Winning share of total weight, 0–1. */
  confidence: number;
  /** Number of non-abstaining per-video predictions in this vote. */
  sampleCount: number;
}

/**
 * Fold per-video results into the channel's language.
 *
 * Confidence-weighted rather than a raw count, so one high-signal
 * 【中文字幕】 title outweighs three ambiguous Han-only ones. Returns
 * `language: null` when the sample is too small or too split to call —
 * the caller leaves `clip_channel.language` NULL and the admin's dropdown
 * decides.
 */
export function voteChannelLanguage(
  results: readonly DetectLanguageResult[],
  options: { minSamples?: number; minShare?: number } = {},
): ChannelLanguageVote {
  const minSamples = options.minSamples ?? DEFAULT_MIN_CHANNEL_SAMPLES;
  const minShare = options.minShare ?? 0.5;

  const classified = results.filter((result) => result.language !== null);
  if (classified.length < minSamples) {
    return {
      language: null,
      source: null,
      confidence: 0,
      sampleCount: classified.length,
    };
  }

  const weights = new Map<ClipLanguage, number>();
  const sources = new Map<ClipLanguage, Set<ClipLanguageSource>>();
  let total = 0;

  for (const r of classified) {
    if (!r.language) continue;
    weights.set(r.language, (weights.get(r.language) ?? 0) + r.confidence);
    const languageSources = sources.get(r.language) ?? new Set<ClipLanguageSource>();
    languageSources.add(r.source);
    sources.set(r.language, languageSources);
    total += r.confidence;
  }
  if (total === 0) {
    return {
      language: null,
      source: null,
      confidence: 0,
      sampleCount: classified.length,
    };
  }

  let best: ClipLanguage | null = null;
  let bestWeight = 0;
  for (const [language, weight] of weights) {
    if (weight > bestWeight) {
      best = language;
      bestWeight = weight;
    }
  }

  const share = bestWeight / total;
  if (!best || share <= minShare) {
    return {
      language: null,
      source: null,
      confidence: share,
      sampleCount: classified.length,
    };
  }

  const winningSources = sources.get(best);
  const source: ClipLanguageSource = winningSources?.has('metadata')
    ? 'metadata'
    : winningSources?.has('model')
      ? 'model'
      : 'heuristic';

  return {
    language: best,
    source,
    confidence: share,
    sampleCount: classified.length,
  };
}

/**
 * Automatic verdicts are snapshots, not locks: later uploads may provide
 * better evidence or reveal a mixed-language channel. Only a human choice is
 * immutable.
 */
export function resolveChannelLanguageUpdate(
  _currentLanguage: ClipLanguage | null,
  currentSource: ClipLanguageSource | null,
  vote: ChannelLanguageVote,
): ChannelLanguageVote | null {
  if (currentSource === 'manual' || vote.sampleCount < DEFAULT_MIN_CHANNEL_SAMPLES) {
    return null;
  }
  return vote;
}
