/**
 * Org-account channels that exist as roster rows but should NEVER be treated
 * as a collaborator. The classifier prompt tells the LLM not to extract these
 * names, but the model occasionally slips ("ぶいすぽ" → trigram-matches the
 * official "ぶいすぽっ！" channel). If we accepted that, collab grouping could
 * treat the org channel as a shared collaborator and bind unrelated streams.
 *
 * Match by slug because slugs are stable and human-curated at seed time.
 * Shared by the worker matcher, reverse-mention linker, and web chip
 * surfaces so the blocklist cannot drift per runtime.
 */
export const ORG_CHANNEL_SLUGS = ['vspo-official', 'vspo-en'] as const;


export function isOrgChannelSlug(slug: string): boolean {
  return (ORG_CHANNEL_SLUGS as readonly string[]).includes(slug);
}

/**
 * Quoted, comma-joined SQL list literal including wrapping parentheses —
 * `${sql.raw(orgChannelSlugSqlList())}` splices it inside `NOT IN …`. The
 * slug values are hardcoded above; no user input flows here.
 */
export function orgChannelSlugSqlList(): string {
  return `(${ORG_CHANNEL_SLUGS.map((s) => `'${s.replace(/'/g, "''")}'`).join(',')})`;
}
