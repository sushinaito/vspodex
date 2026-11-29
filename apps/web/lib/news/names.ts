const JAPANESE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const KANJI_OR_KATAKANA = /[\p{Script=Han}\p{Script=Katakana}]/u;

export const titleCase = (slug: string) => slug.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');

/**
 * A member's Japanese name. Aliases are not ordered (reviewers append
 * nicknames and readings, sorted, so the first is often a romaji handle such as
 * "nazuna") and display names mix in English ("Met Channel / 小森めと",
 * "【VSPO! EN】"). The longest Japanese alias inside the display name is the
 * full name; failing that (EN members), the first alias in kanji or katakana.
 */
export function japaneseName(displayName: string, aliases: readonly string[] | null): string {
  const list = (aliases ?? []).filter((a) => typeof a === 'string' && a.trim());
  const inDisplay = list.filter((a) => JAPANESE.test(a) && displayName.includes(a)).sort((a, b) => b.length - a.length)[0];
  return inDisplay ?? list.find((a) => KANJI_OR_KATAKANA.test(a)) ?? list[0] ?? displayName;
}
