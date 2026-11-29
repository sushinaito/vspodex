/**
 * Query templates for clip-channel discovery.
 *
 * The first version of `discover-clip-channels` ran one Japanese template per
 * talent with `order=date`. Both halves were wrong:
 *
 *   - **`order=date` is close to random sampling.** It returns whoever posted
 *     most recently, not the channels that best match. A prolific clipper who
 *     happened not to upload that week is invisible; a one-off video from a
 *     non-clip channel ranks as highly as a dedicated clipper. Every template
 *     here runs `order=relevance`, with an optional `viewCount` pass to catch
 *     the established channels relevance can bury.
 *   - **Japanese-only queries can only find Japanese channels.** A zh-Hant
 *     clipper titles their video 「精華」 or 「烤肉」, never 「切り抜き」, so
 *     no amount of paging a ja query reaches them.
 *
 * The vocabulary below is the actual community terminology per language, not
 * translations of "clip":
 *   - ja  切り抜き — the standard term.
 *   - zh  切片 (TW/HK's most common word for a clip — this one was MISSING
 *         from the first pass and it cost us a licensed channel literally
 *         named 「VSPO切片」), 精華 (highlights), 烤肉 ("grilled meat", the
 *         subbing-community pun on 生肉 raw / 熟肉 cooked, i.e. subtitled),
 *         翻譯/翻译 (translation), 剪辑/剪輯 (edit).
 *   - en  "clips", "eng sub".
 *   - ko  클립 (clip), 자막 (subtitles).
 *
 * Cost: every entry is one `search.list` page = 100 units. The registry is
 * deliberately small and the CLI takes a hard `--max-units` ceiling, because
 * this is the only expensive call in the entire clips feature.
 */

interface ClipDiscoveryTemplate {
  /** Which language this template is expected to surface. Logged, not trusted. */
  language: 'ja' | 'zh' | 'en' | 'ko';
  query: string;
  /** BCP-47 hint passed to the API as `relevanceLanguage`. */
  relevanceLanguage: string;
  order?: 'relevance' | 'viewCount';
}

/**
 * Group-level templates — run first and always.
 *
 * These find clip channels regardless of which member they clip, which is
 * what you want: a clipper who covers the whole group would otherwise only be
 * found via whichever talent template happened to run.
 */
export const GROUP_TEMPLATES: readonly ClipDiscoveryTemplate[] = [
  { language: 'ja', query: 'ぶいすぽ 切り抜き', relevanceLanguage: 'ja' },
  { language: 'ja', query: 'ぶいすぽっ！ 切り抜き', relevanceLanguage: 'ja', order: 'viewCount' },
  // 切片 first: it is the single most common zh-Hant word for a clip and its
  // omission is what hid 「月見 【VSPO切片】」 from the first sweep.
  { language: 'zh', query: 'VSPO 切片', relevanceLanguage: 'zh-Hant' },
  { language: 'zh', query: 'ぶいすぽ 切片', relevanceLanguage: 'zh-Hant' },
  { language: 'zh', query: 'VSPO 翻譯', relevanceLanguage: 'zh-Hant' },
  { language: 'zh', query: 'ぶいすぽ 精華', relevanceLanguage: 'zh-Hant' },
  { language: 'zh', query: 'VSPO 烤肉', relevanceLanguage: 'zh-Hant' },
  { language: 'zh', query: 'ぶいすぽ 中文字幕', relevanceLanguage: 'zh-Hant' },
  { language: 'zh', query: 'VSPO 剪辑', relevanceLanguage: 'zh-Hans' },
  { language: 'zh', query: 'VSPO 熟肉', relevanceLanguage: 'zh-Hans' },
  { language: 'en', query: 'VSPO clips eng sub', relevanceLanguage: 'en' },
  { language: 'en', query: 'VSPO EN clips', relevanceLanguage: 'en', order: 'viewCount' },
  { language: 'ko', query: 'ぶいすぽ 클립', relevanceLanguage: 'ko' },
  { language: 'ko', query: 'VSPO 한국어 자막', relevanceLanguage: 'ko' },
];

/**
 * The single highest-precision query available, and the only one that is
 * language-INVARIANT: a zh-Hant clipper must paste the same licence string in
 * their description as a ja one, because the agency issues it.
 *
 * Requires the observed licence format, so it only becomes available once
 * Phase 0 has run. `{license}` is substituted with an observed number.
 */
export const LICENSE_TEMPLATE = 'ぶいすぽっ！許諾番号';
