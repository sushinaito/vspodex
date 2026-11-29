/**
 * Pull non-roster collaborator references out of a stream description.
 *
 * VTuber descriptions routinely embed a co-host's channel as a YouTube /
 * Twitch URL ("Collab w/ https://www.youtube.com/@kkb_yumi") or a bare
 * @handle. The LLM classifier already extracts roster co-hosts via the
 * pg_trgm verifier; everything left over — Holo, Niji, indies, casual
 * friends — is what this module captures.
 *
 * Strategy:
 *   1. Regex over title + description for the URL/handle shapes Google's
 *      Generative Language API isn't reliable for on the free tier (no
 *      grounding budget).
 *   2. For each candidate, normalize to (platform, handle?, channelId?).
 *   3. Drop anything that matches a roster channel — those are Source A.
 *   4. Return the remainder for the caller (the classifier) to upsert
 *      into `external_streamer`.
 *
 * Deliberately conservative — false-positives clutter the admin review
 * queue, false-negatives just mean an external chip doesn't appear yet.
 * The regex doesn't follow shortened URLs (lit.link, youtu.be/c/, t.co)
 * because resolving them would require an HTTP fetch per link and most of
 * the value is in the bare youtube.com / twitch.tv mentions.
 */

export interface ExtractedExternal {
  /** What the regex captured — the @handle or legacy channel id. Used as the dedup key. */
  rawName: string;
  platform: 'youtube' | 'twitch';
  /** Bare handle, lowercased; null when only a legacy UC… id was captured. */
  platformHandle: string | null;
  /** UCxxxx legacy channel id; null when handle-only. */
  platformChannelId: string | null;
  /** Full normalized URL — kept so the admin reviewer can click through. */
  channelUrl: string;
}

export interface RosterHandleEntry {
  /** lowercased handle without the leading @ */
  handle?: string | null;
  /** lowercased legacy channel id (UC…) */
  platformChannelId?: string | null;
  platform: 'youtube' | 'twitch';
}

export interface HostContext {
  /**
   * The host channel's slug. Used to derive a "stem" that catches the host's
   * own sub-accounts which aren't registered as platform links — e.g. a
   * stream by `aizawa-ema` whose description links
   * `youtube.com/@AizawaEma_sub` (her Twitch-archive YouTube channel). The
   * exact-match roster filter only knows about the host's registered handle
   * (`@aizawaema`), so `aizawaema_sub` passes through and becomes a bogus
   * external collaborator. The stem-prefix check below filters it out.
   */
  slug: string;
  /**
   * Optional additional name tokens to treat as host stems (e.g. host's
   * display name normalised, or any nicknames). Each entry is normalised the
   * same way as the slug (dashes/underscores/punctuation stripped,
   * lowercased) before comparing.
   */
  extraTokens?: string[] | null;
}

/**
 * Minimum stem length to treat as a meaningful "host name" for the
 * sub-account filter. Short tokens like "naru" or "juno" routinely appear as
 * substrings of unrelated handles ("naruho", "junokid") and would cause
 * false-positive filtering. Stems of 6+ chars are distinctive enough that a
 * startsWith match is reliable evidence of a host-affiliated sub-account.
 */
const HOST_STEM_MIN_LENGTH = 6;

function normaliseHostStem(raw: string): string {
  // Drop separators (dashes, underscores, dots) and lowercase. Keeps ASCII
  // letters/digits + CJK characters. Matches the shape `platform_handle`
  // collisions take ("aizawa-ema" / "aizawaema" / "AizawaEma_sub" all
  // normalise to "aizawaema" as the comparable stem).
  return raw.replace(/[\s._\-@]+/g, '').toLowerCase();
}

function buildHostStems(host?: HostContext | null): Set<string> {
  const stems = new Set<string>();
  if (!host) return stems;
  const candidates = [host.slug, ...(host.extraTokens ?? [])];
  for (const raw of candidates) {
    if (!raw) continue;
    const stem = normaliseHostStem(raw);
    if (stem.length >= HOST_STEM_MIN_LENGTH) stems.add(stem);
  }
  return stems;
}

function isHostSubAccountHandle(captured: string, hostStems: Set<string>): boolean {
  if (hostStems.size === 0) return false;
  const norm = normaliseHostStem(captured);
  if (!norm) return false;
  for (const stem of hostStems) {
    // startsWith catches both exact matches ("kaminariqpi") and suffixed
    // sub-accounts ("aizawaema_sub", "tachibanahinanoyt"). A trailing
    // separator isn't required — descriptions sometimes write
    // "@AsumiSenaArchive" with no separator at all.
    if (norm.startsWith(stem)) return true;
  }
  return false;
}

/**
 * URL/handle patterns. Run against the raw text — no DOM, no fetching.
 * Order matters: the channel-id forms must come BEFORE the @-handle form
 * so a "youtube.com/channel/UCxxx" mention doesn't get re-captured by a
 * later regex as "channel/UCxxx".
 *
 * Each regex captures the identifying token in group 1. The platform and
 * channel-vs-handle distinction is set by the regex's slot in the table.
 */
/**
 * True when the text before `at` (an `@`) is an email local part, so a dotted
 * capture after it is an address domain: `contact_@ab.jp`, `contact!@ab.jp`,
 * `"contact"@ab.jp`. The lookbehind already rules out a letter or digit right
 * before the `@`, which is how these slipped through. An unquoted local part
 * cannot end in `.`, so `ft.@moshu.o` stays a mention; `/` is left out because
 * `w/@handle` is a mention prefix, not an address.
 */
function endsEmailLocalPart(text: string, at: number): boolean {
  const before = text.slice(Math.max(0, at - 66), at);
  // Quoted local part: spaces and escapes are allowed, line breaks are not.
  if (/"(?:[^"\\\r\n]|\\[^\r\n])*"$/.test(before)) return true;
  const local = /[A-Za-z0-9!#$%&'*+=?^_`{|}~.-]+$/.exec(before)?.[0] ?? '';
  return /[A-Za-z0-9]/.test(local) && !local.endsWith('.');
}

/** `@v1.0.0`, `@v1.2.3-rc.1`: release notes, not handles. */
const VERSION_SHAPED = /^v?\d+(?:\.\d+)+(?:-[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?$/i;

interface Pattern {
  re: RegExp;
  platform: 'youtube' | 'twitch';
  // 'handle' | 'channelId'
  kind: 'handle' | 'channelId';
  urlBuilder: (captured: string) => string;
  /**
   * When set, matches that START inside text already consumed by an earlier
   * pattern are skipped. Only the bare-@ lane needs this — it deliberately
   * scans raw prose, so without it the `/@` inside a youtube.com URL that an
   * earlier lane already matched gets picked up a second time. The URL lanes
   * themselves don't need it: their prefixes (`channel/`, `c/`, `user/`, `@`)
   * are mutually exclusive at the same offset, which is what the
   * "order matters" note above is really about.
   */
  skipConsumed?: boolean;
  /**
   * Extra shape check on the captured token, given the full text and the
   * match offset (the `@`); a false result drops the match.
   */
  accept?: (captured: string, text: string, at: number) => boolean;
}

const PATTERNS: Pattern[] = [
  // youtube.com/channel/UCxxxx (legacy id form)
  {
    re: /(?:https?:\/\/)?(?:www\.)?youtube\.com\/channel\/(UC[a-zA-Z0-9_-]{20,24})\b/gi,
    platform: 'youtube',
    kind: 'channelId',
    urlBuilder: (id) => `https://www.youtube.com/channel/${id}`,
  },
  // youtube.com/c/<vanity>  (legacy custom-URL form, still common in JP
  // descriptions). The vanity name is opaque to us — we capture it as a
  // handle candidate and let `fetchAndUpsertExternalStream` resolve it via
  // the YouTube API (forCustomUrl → channel id). Must come BEFORE the
  // `youtube.com/@handle` pattern so the `c/` prefix wins the match.
  {
    re: /(?:https?:\/\/)?(?:www\.)?youtube\.com\/c\/([A-Za-z0-9._-]{2,40})\b/gi,
    platform: 'youtube',
    kind: 'handle',
    urlBuilder: (v) => `https://www.youtube.com/c/${v}`,
  },
  // youtube.com/user/<username>  (legacy username form, predates @handles).
  // Same shape as `/c/` — opaque vanity that the API call resolves.
  {
    re: /(?:https?:\/\/)?(?:www\.)?youtube\.com\/user\/([A-Za-z0-9._-]{2,40})\b/gi,
    platform: 'youtube',
    kind: 'handle',
    urlBuilder: (u) => `https://www.youtube.com/user/${u}`,
  },
  // youtube.com/@handle  (canonical handle form)
  {
    re: /(?:https?:\/\/)?(?:www\.)?youtube\.com\/@([A-Za-z0-9._-]{3,30})\b/gi,
    platform: 'youtube',
    kind: 'handle',
    urlBuilder: (h) => `https://www.youtube.com/@${h}`,
  },
  // Bare @handle, outside a URL. JP collab descriptions overwhelmingly list
  // partners as a bare `@TokoyamiTowa` block at the top of the description
  // (https://tsubaki-sable.vercel.app/watch/youtube/3qHQUX4BcMs is a
  // representative case). Without this lane, the URL-form pattern above
  // captures nothing for those streams and the chip strip is left to the
  // LLM-name extractor — which routinely misses handle-shaped mentions
  // because they don't read as personal names.
  //
  // Safeguards against false positives:
  //   - Negative lookbehind on `[A-Za-z0-9]` so we don't capture inside
  //     email addresses (`foo@bar.com`) or mid-token chars
  //     (`prefix@handle`). `/` is non-alphanumeric, so the lookbehind on its
  //     own would let this lane re-fire on the `/@handle` inside a URL the
  //     pattern above already matched — `skipConsumed` is what stops it.
  //     That matters because the two lanes do NOT always agree on the key:
  //     this one's charset excludes `.`, so on `youtube.com/@kkb.yumi` it
  //     captured the truncated `kkb`, which dedupes under a different key
  //     than the URL lane's `kkb.yumi` and survived as a phantom second
  //     external streamer — one that the `ON CONFLICT (lower(platform_handle))`
  //     upsert could then bind to a pre-existing APPROVED row whose handle
  //     happens to equal the truncated prefix, chipping a real person onto a
  //     stream that never mentioned them.
  //   - A `.` is captured only BETWEEN handle characters, so a bare dotted
  //     handle (`@qualiaquch.5487`, `@moshu.o`) is taken whole while a
  //     sentence-final `@Baz.` stays `baz`. Truncating it used to upsert the
  //     prefix as a separate identity — for Moshu, an unrelated account.
  //     Version-shaped tokens (`@v1.0.0`, `@v1.2.3-rc.1`) and email domains
  //     (`contact_@ab.jp`, see endsEmailLocalPart) are dropped outright, and
  //     the 3–30 length bound applies to the whole dotted handle.
  //   - The existing `rosterHandleSet` and `hostStems` filters still apply,
  //     so a bare mention of the host's own @handle (or any roster
  //     member's) is dropped, same as the URL form.
  //
  // Twitter @handles use the same `@name` shape, so this regex will also
  // capture them when they appear bare in a description. Worst case: a
  // pending external_streamer row gets created with a Twitter handle that
  // happens to not resolve as a YouTube handle, and admin rejects it.
  // Acceptable cost — admins already gate every external before it chips.
  {
    re: /(?<![A-Za-z0-9])@([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)\b/g,
    platform: 'youtube',
    kind: 'handle',
    urlBuilder: (h) => `https://www.youtube.com/@${h}`,
    skipConsumed: true,
    accept: (h, text, at) => h.length >= 3 && h.length <= 30 && !VERSION_SHAPED.test(h)
      && !(h.includes('.') && endsEmailLocalPart(text, at)),
  },
  // twitch.tv/login (login name form — Twitch has no @ prefix in URLs)
  {
    re: /(?:https?:\/\/)?(?:www\.)?twitch\.tv\/([A-Za-z0-9_]{4,25})\b/gi,
    platform: 'twitch',
    kind: 'handle',
    urlBuilder: (h) => `https://www.twitch.tv/${h}`,
  },
];

/**
 * Patterns to ignore even when they otherwise match. These are non-channel
 * paths on the same hosts that the regexes would otherwise scoop up
 * (twitch.tv/videos/123, youtube.com/playlist, …). Kept as a deny-list so
 * the primary regexes stay simple.
 */
const BLOCKLIST: Record<string, Set<string>> = {
  // Note: `c` and `user` used to live here as denials — back when the only
  // youtube.com pattern was `@handle` they would have been mis-captured as
  // handles. Now both have dedicated patterns above that route the actual
  // vanity / username on to the YouTube API for resolution, so the denial
  // is no longer needed.
  youtube: new Set([
    'watch', 'playlist', 'shorts', 'live', 'embed', 'feed',
    // Unrelated account formerly misidentified as Kamito. Database constraint
    // also rejects direct writes; keep the real -kamitochannel-2486 account.
    'kamitochannel', 'ucupdgqgfa4rw7mklvk7wwyg',
  ]),
  twitch: new Set([
    'videos',
    'directory',
    'p',
    'team',
    'turbo',
    'subscriptions',
    'downloads',
    'jobs',
    'about',
  ]),
};

/**
 * Credit-section markers. When any of these appears in the ~250-char window
 * preceding a captured URL/handle (or in the same paragraph, whichever is
 * shorter), the capture is dropped as a credit attribution rather than a
 * collaborator.
 *
 * Real-world false-positive that motivated this: stream `SyzCqAHtbuM` (host
 * 紫宮るな) lists BGM providers under `🌙使用させていただいてる素材` with
 * `youtube.com/channel/UCir67pOSMAaswHt5dj47KDA` (柊 羽音, a BGM creator),
 * plus `🌙illustrator 西沢5㍉さん`, `🌙 Live2d 白沢飾音さん`, and a bare
 * `鬼かわのイラストは七彩@sitisaieさん`. Pre-fix all three got chipped as
 * collaborators on the watch page.
 *
 * The list intentionally covers JP and EN phrasings since descriptions mix
 * both freely. Markers are tested with their own RegExp instance so the
 * `g` flag on the URL patterns doesn't bleed lastIndex across calls.
 *
 * EN-VTuber footers (e.g. stream rymKBJSbmAc, host Narin Mikure【VSPO! EN】)
 * use a `『 Stream credits 』` block with per-line role labels —
 * `Starting screen illustration: @x`, `animation: @y`, `Stinger: @z`,
 * `Chat CSS: @w` — plus the JP designer/rigger shorthand `ママ: @a`
 * (character designer) / `パパ: @b` (Live2D rigger). Pre-fix all of these
 * got chipped as collaborators on what is a solo stream. The markers below
 * cover those role labels; `illustration` is matched standalone (not just
 * `illustration by`) so the first credit line anchors the whole block.
 */
/**
 * Perspective words. A line that pairs one of these with a 「動画：」 label is
 * a collaborator's POV recording — 「〇〇さん視点の動画：https://youtube.com/@x」
 * or, label-first, 「動画：〇〇さん視点 https://…」 — not an editor credit.
 * Kept as one alternation so the lookbehind and lookahead below agree.
 */
const POV_WORDS = ['視点', '目線', '\\bPOV\\b', 'perspective'];
const POV_ALT = `(?:${POV_WORDS.join('|')})`;

/**
 * Colon-anchored 「動画」 label, minus POV lines: the marker is skipped when a
 * perspective word sits within the same line, before the label (`視点の動画：`)
 * or anywhere after it (`動画：〇〇視点 …`). Both windows stop at `\n`, so a
 * POV line never rescues a genuine 「動画：@editor」 credit on the next line.
 */
const VIDEO_LABEL_MARKER = new RegExp(
  `(?<!${POV_ALT}[^\\n]{0,12})動画\\s*[:：](?![^\\n]*${POV_ALT})`,
  'i',
);

const CREDIT_MARKERS: RegExp[] = [
  /\bBGM\b/i,
  /楽曲(?:提供)?/,
  /音源(?:提供)?/,
  /音楽(?:提供)?/,
  /効果音/,
  /Live\s*2[Dd]/,
  /リガー/,
  /イラスト(?:レーター)?/,
  // Hiragana and halfwidth spellings of the same word. The katakana marker
  // above matches neither, and hiragana is what the corpus actually uses:
  // 橘ひなの writes 「×いらすと( @handle )」 and 一ノ瀬うるは 「いらすと(@handle)」
  // on nearly every stream. Those two hosts alone account for ~690 credit
  // rows that reached the review queue in the three months AFTER this filter
  // shipped — the single largest source of queue garbage.
  /いらすと/,
  /ｲﾗｽﾄ/,
  /illustrator/i,
  /illustration/i,
  /モデリング/,
  /配信モデル/,
  /ロゴデザイン/,
  // Stream-asset section headers, JP. These label the artist who drew the
  // overlay / standby / thumbnail art — never a collab partner. 如月れん's
  // descriptions credit ひよりん* under 【配信画面】 with a bare
  // `youtube.com/channel/UC…` link, which pre-fix chipped her as a
  // collaborator on 90 of れん's streams (and on no other host's — the
  // signature of an asset provider rather than a co-streamer).
  //
  // `画面` is matched only as the tail of these specific compounds, not
  // standalone: descriptions say things like 「画面が見づらい」 in prose, and a
  // bare /画面/ would suppress collab captures in the same paragraph.
  /配信画面/,
  /待機画面/,
  /開始画面/,
  /終了画面/,
  /配信素材/,
  /オーバーレイ/,
  /素材.*(?:使用|提供)/,
  /(?:使用|提供).*素材/,
  /music\s*by/i,
  /art\s*by/i,
  /character\s*design/i,
  // JP short form of "thumbnail". `\bthumbnail\b` below is EN-only and never
  // covers 「サムネ：@x」 or 「素敵なサムネイラストは【@x】さんより」, which is the
  // second most common credit shape in the corpus (英リサ, 花芽すみれ, 龍巻ちせ).
  /サムネ/,
  // Colon-anchored production-role labels, same rationale as the mama/papa
  // block below: bare 「動画」「編集」 appear in ordinary prose ("動画は明日"),
  // so only the label form counts. Covers the song/MV credit footers that
  // 猫汰つな, 白波らむね and 花芽すみれ use on cover uploads —
  // `mix：@x 様` / `Movie：@y` / `ロゴ：@z さん`.
  /\bmix\s*[:：]/i,
  /\bmovie\s*[:：]/i,
  /\bvocal\s*[:：]/i,
  // 「動画：」 — except on POV lines (see VIDEO_LABEL_MARKER): 「〇〇さん視点の
  // 動画：https://youtube.com/@partner」 links a co-streamer's recording.
  VIDEO_LABEL_MARKER,
  /編集\s*[:：]/,
  /ロゴ\s*[:：]/,
  // 「歌つくった：@x 様 / 動画つくった：@y 様」 — the same credit written as a
  // verb instead of a noun label.
  /(?:歌|動画|絵|曲)\s*つく(?:った|りました)/,
  // EN "Stream credits" block role labels + JP/EN mama/papa shorthand.
  // EN VTuber footers (stream wNUIh-dsC0g / 4tYSXntGLDg, host Juno Umezono)
  // write the designer/rigger/composer credits in English —
  // `mama: @x`, `papa: @y`, `OP song: @z ft. @w` — colon-anchored so the
  // bare words "mama"/"papa" in prose don't trip the filter.
  /\bcredits?\b/i,
  /\banimation\b/i,
  /\bstinger\b/i,
  /\boverlay\b/i,
  /\bthumbnail\b/i,
  /\bchat\s*css\b/i,
  // Colon-anchored so the bare words in prose (「ママにお願いした」) don't trip
  // the filter — plus the bracketed section-header form, which is how ~610
  // descriptions in the corpus write the same credit (【ママ】\n東西 様\n…).
  /ママ\s*[:：]/,
  /パパ\s*[:：]/,
  /[【\[]\s*ママ\s*[】\]]/,
  /[【\[]\s*パパ\s*[】\]]/,
  /\bmama\s*[:：]/i,
  /\bpapa\s*[:：]/i,
  /\b(?:op|ed)\s*song\b/i,
];

/**
 * A credit label names ONE person. If the label already names its own target
 * on its own line — `ｲﾗｽﾄ：https://x.com/tiimukai さんありがとう✨` — then it is
 * spent, and a handle on a LATER line of the same paragraph is a different
 * person who is not covered by it. 花芽すみれ's V最協 description does exactly
 * this: the illustrator credit is line 1 and the four match participants
 * follow on lines 2-5.
 *
 * Returns true when every occurrence of `marker` in `para` sits on a line that
 * already carries a handle or URL after it, and none of those lines is the
 * last line (the one our match is on). Bare section headers —
 * `【配信画面】\nひよりん\nhttps://…`, `使用BGM\n茶葉のぎか 様` — carry no target on
 * the label line, so they stay unspent and keep suppressing what follows.
 *
 * "Spent" is per PERSON, not per line: the label names an account, and when
 * `captured` IS that account — 「イラスト：〇〇さん(@aaa)」 then
 * 「https://youtube.com/@aaa」 on the next line — the later link is the same
 * illustrator credited twice, still covered, still suppressed (as it was
 * before the spent rule existed). Only a DIFFERENT account on a later line is
 * the participant the rule rescues.
 */
function creditLabelIsSpentBefore(para: string, marker: RegExp, captured: string): boolean {
  const lines = para.split('\n');
  const capturedLower = captured.toLowerCase();
  // The captured token sits at the end of the window, i.e. on the last line.
  const lastIdx = lines.length - 1;
  // A multi-line credits block gives EVERY line its own `label: @handle`, and
  // only some of those labels are known markers (`Stinger:` is, `In queue +
  // ending screen:` is not). If the match's own line has that shape, it is a
  // credit line too and the block still covers it — spending an earlier label
  // must not rescue it. A participant list is the opposite shape: bare names
  // and handles with no colon-label (`ごーさん  @go13151`).
  const matchLine = lines[lastIdx] ?? '';
  if (/[:：]\s*@?[\w-]*$/.test(matchLine)) return false;
  let sawMarker = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const m = marker.exec(line);
    if (!m) continue;
    sawMarker = true;
    // A marker on the same line as the match always applies to it.
    if (i === lastIdx) return false;
    const after = line.slice(m.index + m[0].length);
    if (!/@[\w-]{2,}|https?:\/\/|twitter\.com|x\.com|youtube\.com|t\.co/i.test(after)) return false;
    // The label's own target is the account we are looking at → the label
    // still covers this match.
    if (namedAccounts(after).has(capturedLower)) return false;
  }
  return sawMarker;
}

/**
 * Account tokens a credit line names after its label — bare `@handle`,
 * `youtube.com/@handle`, `/channel/UC…`, `/c/`・`/user/` vanities,
 * `twitch.tv/login`, and `twitter.com`/`x.com` paths (the same handle on X is
 * the usual way JP credits identify the person). Lowercased, so they compare
 * directly against the extractor's lowercased capture. The dotted-handle tail
 * (`kkb.yumi`) is kept but a trailing sentence dot is not.
 */
const NAMED_ACCOUNT_RE =
  /(?:@|channel\/|twitch\.tv\/|youtube\.com\/(?:c|user)\/|(?:twitter|x)\.com\/)([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)/gi;

function namedAccounts(text: string): Set<string> {
  const out = new Set<string>();
  // Fresh instance per call: the shared `g` regex would carry lastIndex over.
  const re = new RegExp(NAMED_ACCOUNT_RE.source, NAMED_ACCOUNT_RE.flags);
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m[1]) out.add(m[1].toLowerCase());
  }
  return out;
}

/**
 * Look back from the captured token's index for evidence that it lives
 * inside a credits/materials block. The window is bounded by:
 *
 *   - the previous double-newline (`\n\n`) — most JP descriptions separate
 *     credits from collab lists with a blank line; respecting that boundary
 *     avoids leaking a credit marker out of its own paragraph into the
 *     collab section that follows.
 *   - a hard 250-char ceiling, used when there's no preceding blank line
 *     (single-paragraph descriptions, or the credit header appearing close
 *     enough to the URL that the ceiling never binds).
 *
 * The narrower of the two wins. Returns `true` if any CREDIT_MARKER matches
 * inside the window. `captured` is the token at `matchIndex`, needed to tell
 * a re-mention of the credited account from a different person
 * (`creditLabelIsSpentBefore`).
 */
function isInCreditSection(text: string, matchIndex: number, captured: string): boolean {
  if (matchIndex <= 0) return false;
  const ceilingStart = Math.max(0, matchIndex - 250);
  const window = text.slice(ceilingStart, matchIndex);
  if (!window) return false;

  // Split the lookback window into paragraphs (any run of ≥2 newlines is a
  // boundary; runs of `\n\n\n` etc. collapse into a single split). The URL
  // lives at the end of the LAST element; everything before it is "earlier
  // paragraphs" we use to detect a credit context.
  const paragraphs = window.split(/\n{2,}/);
  const urlPara = paragraphs[paragraphs.length - 1] ?? '';
  for (const marker of CREDIT_MARKERS) {
    if (marker.test(urlPara) && !creditLabelIsSpentBefore(urlPara, marker, captured)) return true;
  }

  // Peek one paragraph back IF it looks like a section header — i.e. a
  // CREDIT_MARKER accounts for most of its trimmed text. Catches the
  // `使用BGM\n\n茶葉のぎか 様\nhttps://...` shape where the user puts the
  // credit label on its own line, then the body in the next paragraph;
  // without this rescue the blank-line break hides the header from the
  // lookback and the URL gets chipped as a real collaborator.
  //
  // Bounded to "header-shaped" paragraphs (marker ≥ 50% of trimmed
  // length) so a long sentence that happens to mention BGM credits and
  // is then followed by an unrelated collab section still treats the
  // collab section as fresh — preserves the
  // `'BGM credits go here'`-then-`'Collab list:'` test invariant.
  if (paragraphs.length >= 2) {
    const prev = paragraphs[paragraphs.length - 2]!.trim();
    if (prev) {
      for (const marker of CREDIT_MARKERS) {
        const m = marker.exec(prev);
        if (!m) continue;
        if (m[0].length * 2 >= prev.length) return true;
      }
    }
  }
  return false;
}

/**
 * Extract external streamer candidates from a stream's title + description.
 *
 * @param text          Title + description to scan.
 * @param rosterHandles Active roster's platform handles + channel ids.
 *                      Exact-match filter drops mentions of any roster member.
 * @param host          Host channel context. When provided, captured handles
 *                      that look like the host's own sub-account
 *                      (`aizawaema_sub`, `tachibanahinanoyt`, …) are filtered
 *                      out. Without this, the host's archive/alt YouTube
 *                      channel ends up rendered as a collaborator on every
 *                      stream that links to it from the description.
 */
export function extractExternalStreamers(
  text: string,
  rosterHandles: RosterHandleEntry[],
  host?: HostContext | null,
): ExtractedExternal[] {
  if (!text) return [];
  const rosterHandleSet = new Set<string>();
  const rosterChannelIdSet = new Set<string>();
  for (const r of rosterHandles) {
    if (r.handle) {
      // channel_platform_link stores handles with a leading "@"
      // ("@hanabichoya"); the regex captures the bare form ("hanabichoya").
      // Normalize both sides to the bare lowercased form for comparison.
      const bare = r.handle.replace(/^@/, '').toLowerCase();
      if (bare) rosterHandleSet.add(bare);
    }
    if (r.platformChannelId) rosterChannelIdSet.add(r.platformChannelId.toLowerCase());
  }
  const hostStems = buildHostStems(host);

  const dedup = new Map<string, ExtractedExternal>();
  // Half-open [start, end) character ranges the URL-shaped lanes have already
  // matched. Recorded for EVERY match, including ones the blocklist or the
  // credit-section filter goes on to reject — a rejected `youtube.com/@x` is
  // still text that belongs to the URL lane, and letting the bare-@ lane
  // re-scan it would resurrect the capture the earlier lane deliberately
  // dropped.
  const consumed: Array<[number, number]> = [];
  for (const p of PATTERNS) {
    p.re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = p.re.exec(text)) !== null) {
      const captured = m[1];
      if (!captured) continue;
      if (p.accept && !p.accept(captured, text, m.index)) continue;
      const matchStart = m.index;
      if (p.skipConsumed) {
        // Test the match START (the `@`) rather than the whole span: a bare
        // mention that begins outside every URL is a real mention even if it
        // happens to abut one.
        if (consumed.some(([s, e]) => matchStart >= s && matchStart < e)) continue;
      } else {
        consumed.push([matchStart, matchStart + m[0].length]);
      }
      const lower = captured.toLowerCase();
      const denied = BLOCKLIST[p.platform];
      if (denied?.has(lower)) continue;
      // Drop captures that sit inside a credits/materials section — BGM /
      // illustrator / Live2D rigger attributions, not actual collaborators.
      if (isInCreditSection(text, m.index, captured)) continue;

      if (p.kind === 'handle') {
        // YouTube accepts `youtube.com/@UCxxxxxxxxxxxxxxxxxxxxxx` as a
        // legitimate URL — it redirects to the channel page. The captured
        // token IS a legacy channel id, not a real handle, so route it to
        // the channel-id lane so the row dedupes with any `channel/UCxxx`
        // mention of the same account on another stream.
        if (p.platform === 'youtube' && /^UC[A-Za-z0-9_-]{20,24}$/.test(captured)) {
          if (rosterChannelIdSet.has(lower)) continue;
          const key = `youtube:channelId:${lower}`;
          if (dedup.has(key)) continue;
          dedup.set(key, {
            rawName: captured,
            platform: 'youtube',
            platformHandle: null,
            platformChannelId: captured,
            // Use the canonical /channel/ form so admin clicks land on the
            // real channel page — youtube.com/@UCxxx redirects but is the
            // less-canonical surface.
            channelUrl: `https://www.youtube.com/channel/${captured}`,
          });
          continue;
        }
        // youtube and twitch are namespaced separately. A roster member's
        // Twitch login can coincidentally equal an external streamer's
        // YouTube handle, so dedup is per (platform, key).
        if (rosterHandleSet.has(lower)) continue;
        if (isHostSubAccountHandle(captured, hostStems)) continue;
        const key = `${p.platform}:handle:${lower}`;
        if (dedup.has(key)) continue;
        dedup.set(key, {
          rawName: captured,
          platform: p.platform,
          platformHandle: lower,
          platformChannelId: null,
          channelUrl: p.urlBuilder(captured),
        });
      } else {
        // UC… legacy channel id. Case-preserved in the URL but matched
        // case-insensitively against the roster. UC ids are opaque and
        // can't be stem-matched against a host slug, so the sub-account
        // filter doesn't apply here — only the roster exact-match check
        // protects this lane.
        if (rosterChannelIdSet.has(lower)) continue;
        const key = `youtube:channelId:${lower}`;
        if (dedup.has(key)) continue;
        dedup.set(key, {
          rawName: captured,
          platform: 'youtube',
          platformHandle: null,
          platformChannelId: captured,
          channelUrl: p.urlBuilder(captured),
        });
      }
    }
  }
  return Array.from(dedup.values());
}
