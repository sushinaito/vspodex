/**
 * Whether the header typeahead should ask the server for a query. A single
 * Latin letter or digit matches most of the catalogue and is the most
 * expensive D1 search there is, so ASCII queries wait for a second code
 * point. One kana or kanji is already selective and keeps the old behaviour.
 */
export function shouldFetchTypeahead(q: string): boolean {
  const points = [...q].length;
  if (points === 0) return false;
  return /^[\x00-\x7f]*$/.test(q) ? points >= 2 : true;
}
