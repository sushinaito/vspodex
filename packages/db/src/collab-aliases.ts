/**
 * Two-character Japanese nicknames are useful collab signals but unsafe as a
 * blanket substring rule: common aliases such as "もか" and "るな" appear in
 * unrelated prose often enough to create phantom collaborators.
 *
 * Keep the exception deliberately tiny and keyed by the reviewed channel
 * slug. Longer aliases continue to use the general length rule below.
 */
const CURATED_SHORT_COLLAB_ALIASES: Readonly<Record<string, readonly string[]>> = {
  'nekota-tsuna': ['つな'],
  'tsumugi-kokage': ['つむ'],
};

/**
 * Whether a reviewed channel alias is specific enough to identify a
 * collaborator in stream title/description text.
 *
 * - Existing aliases continue to require at least three characters.
 * - Explicitly reviewed two-character collab shorthand is allowlisted above.
 */
export function isCollabAliasTokenEligible(slug: string, rawAlias: string): boolean {
  const alias = rawAlias.trim().toLowerCase();
  if (!alias) return false;
  if (alias.length >= 3) return true;
  return CURATED_SHORT_COLLAB_ALIASES[slug]?.includes(alias) ?? false;
}
