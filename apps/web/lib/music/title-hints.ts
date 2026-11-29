/**
 * Best-effort title / artist extraction from raw upload titles.
 *
 * Used in two places:
 *   - The inline approve form pre-fills the song-creation fields.
 *   - The bulk-approve flow uses these as the canonical_title for the song
 *     it creates per row (no manual edit step).
 *
 * Heuristics are intentionally permissive — admins still get a chance to
 * edit in the inline form, and bulk-approved rows can be edited via the
 * song detail page later.
 */

const NOISE_KEYWORDS_RE = /歌ってみた|うたってみた|covered\s+by|\bcover\b|\bMV\b|オリジナル(?:曲|ソング|楽曲)|【\s*[Oo]riginal[^】]*】|【\s*[Cc]over\s*】|【\s*MV\s*】/g;

/**
 * Extract the song title from a raw upload title. Strips brackets,
 * cover/MV markers, hashtags, and channel-name suffixes (the part after
 * "/").
 */
export function titleHint(raw: string): string {
  let s = raw;
  s = s.replace(/【[^】]*】/g, ' ');
  s = s.replace(/「([^」]*)」/g, '$1');
  s = s.replace(/『([^』]*)』/g, '$1');
  s = s.replace(NOISE_KEYWORDS_RE, ' ');
  s = s.replace(/\s+[#＃]\S+/g, ' ');
  s = s.split(/[\/／]/)[0] ?? s;
  return s.replace(/\s+/g, ' ').trim().slice(0, 200);
}

/**
 * Extract the original artist from a raw upload title. Looks for "/ Artist"
 * suffixes (the second segment after a slash) and "covered by Artist".
 * Returns empty string when nothing is found.
 */
export function artistHint(raw: string): string {
  const slashMatch = raw.match(/[\/／]\s*([^\/／【「『#＃]+?)\s*(?:【|「|『|#|＃|$)/);
  if (slashMatch?.[1]) return slashMatch[1].trim().slice(0, 200);
  const byMatch = raw.match(/(?:covered\s+by|cover\s+by)\s+([^\/【「『#＃]+)/i);
  if (byMatch?.[1]) return byMatch[1].trim().slice(0, 200);
  return '';
}
