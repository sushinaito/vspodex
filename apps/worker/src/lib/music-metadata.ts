export interface MusicRosterEntry {
  id: string;
  displayName: string;
  aliases: string[] | null;
}

const MUSIC_MARKERS_RE =
  /\b(?:cover(?:ed)?(?:\s+by)?|official\s+(?:music\s+)?video|music\s+video|mv)\b|歌ってみた|うたってみた|オリジナル(?:曲|ソング|楽曲)/gi;
const LEADING_DECORATION_RE = /^[\s\p{Emoji_Presentation}\p{Extended_Pictographic}\uFE0F]+/u;

/**
 * Derive a display-safe composition title from a curated music upload title.
 * The raw upload title remains on performance.title_raw for audit/search.
 */
export function normalizePlaylistSongTitle(raw: string): string {
  let value = raw.trim().replace(LEADING_DECORATION_RE, '');

  const quoted = value.match(/[「『]([^」』]+)[」』]/)?.[1]?.trim();
  const quoteIndex = value.search(/[「『]/);
  const prefix = quoteIndex > 0 ? value.slice(0, quoteIndex).trim() : '';

  // A meaningful prefix is usually the song title followed by a bracketed
  // singer/format credit ("Beyond The Way 『Remia COVER』"). Promotional copy
  // such as a subscriber thank-you is not a title; prefer its quoted span.
  if (prefix && !/(?:登録者|ありがとう|記念|anniversary)/i.test(prefix)) {
    value = prefix;
  } else if (quoted) {
    value = quoted;
  }

  value = value.split(/\s+[\/／]\s+/)[0] ?? value;
  value = value.replace(/【[^】]*】/g, ' ');
  value = value.replace(/[「」『』]/g, ' ');
  value = value.replace(MUSIC_MARKERS_RE, ' ');
  value = value.replace(/\s+[#＃]\S+/g, ' ');
  return value.replace(/\s+/g, ' ').trim().slice(0, 200);
}

function displayNameForms(displayName: string): string[] {
  const undecorated = displayName.split(/[\/【]/)[0]?.trim();
  return undecorated ? [undecorated] : [];
}

function containsName(title: string, name: string): boolean {
  const normalizedName = name.trim();
  if (normalizedName.length < 4) return false;
  if (/^[\x00-\x7F]+$/.test(normalizedName)) {
    const escaped = normalizedName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i').test(title);
  }
  return title.includes(normalizedName);
}

/**
 * Match only curated roster names present in the upload title. The uploader
 * is always retained as a vocalist fallback, and short nickname aliases are
 * ignored to avoid mid-word false attribution.
 */
export function findPlaylistPerformerIds(
  title: string,
  primaryChannelId: string,
  roster: readonly MusicRosterEntry[],
): string[] {
  const ids = new Set<string>([primaryChannelId]);
  for (const entry of roster) {
    const forms = [...displayNameForms(entry.displayName), ...(entry.aliases ?? [])]
      .filter((name, index, all) => all.indexOf(name) === index)
      .sort((a, b) => b.length - a.length);
    if (forms.some((name) => containsName(title, name))) ids.add(entry.id);
  }
  return [...ids];
}
