/**
 * Strip honorific suffixes (Japanese 先輩/さん/ちゃん..., English -san/-senpai)
 * from a name before passing it through trigram similarity. The first prod
 * backfill of the LLM classifier produced misses like "ひなの先輩" failing to
 * match 橘ひなの — the suffix throws off pg_trgm scoring. Normalizing both
 * sides at compare-time isn't possible without changing the index, so we
 * normalize the rawName (the LLM-extracted side) before lookup instead.
 *
 * Conservative list — only suffixes that almost never appear inside a real
 * name. Order matters: longer suffixes first (`さん` before `ん`).
 */

// `せんぱい` / `こうはい` are the all-kana spellings of 先輩 / 後輩 and are just
// as common in stream descriptions ("べにせんぱいが先生してくれます"). Without
// them the stem keeps the suffix and the trigram score drops — the same miss
// 先輩 was added for. Longer suffixes stay first so `せんぱい` wins over `い`
// were a shorter one ever added.
const JP_HONORIFICS = [
  'せんぱい',
  'こうはい',
  '先輩',
  '後輩',
  '様',
  'さん',
  'ちゃん',
  'くん',
  'たん',
  'っち',
];
const EN_HONORIFICS = /\s+(senpai|sama|san|chan|kun)$/i;

export function normalizeForMatch(raw: string): string {
  let s = raw.trim();
  // Strip Japanese honorifics from the tail. Repeat once in case of stacked
  // forms ("ひなのちゃんさん" -> "ひなの").
  for (let pass = 0; pass < 2; pass++) {
    for (const suffix of JP_HONORIFICS) {
      if (s.endsWith(suffix) && s.length > suffix.length) {
        s = s.slice(0, -suffix.length);
        break;
      }
    }
  }
  s = s.replace(EN_HONORIFICS, '');
  return s.trim();
}
