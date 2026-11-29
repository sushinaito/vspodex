/** The instant reviewer's identity lookup: approved, active VSPO channels and approved external identities whose
 * name, handle, aliases or slug contain the term (at most 10 rows). instr(), not LIKE: D1 refuses a LIKE pattern
 * over 50 bytes (about 16 Japanese characters), and a plain substring needs no escaping. The term is folded the way
 * LIKE folded case, ASCII letters only (SQLite lower() is ASCII-only too), so other characters compare exactly. */
export const IDENTITY_LOOKUP_SQL=`/* identity */ SELECT 'channel' kind, id, display_name name, x_handle handle, aliases FROM public__channel
 WHERE is_active=1 AND review_status='approved' AND ?1<>'' AND (instr(lower(display_name),?1)>0 OR instr(lower(coalesce(aliases,'')),?1)>0
   OR instr(lower(coalesce(x_handle,'')),?1)>0 OR instr(lower(slug),?1)>0
   OR (ltrim(?1,'@')<>'' AND EXISTS(SELECT 1 FROM public__channel_platform_link l WHERE l.channel_id=public__channel.id AND instr(lower(coalesce(l.platform_handle,'')),ltrim(?1,'@'))>0)))
 UNION ALL SELECT 'external', id, coalesce(display_name,raw_name), platform_handle, aliases FROM public__external_streamer
 WHERE review_status='approved' AND ?1<>'' AND (instr(lower(coalesce(display_name,'')),?1)>0 OR instr(lower(raw_name),?1)>0
   OR instr(lower(coalesce(platform_handle,'')),?1)>0 OR instr(lower(aliases),?1)>0 OR instr(lower(coalesce(secondary_handle,'')),?1)>0)
 LIMIT 10`;
/** The lookup term: trimmed, at most 100 characters, ASCII letters lower-cased. */
export const identitySearchTerm=(term:string)=>term.trim().slice(0,100).replace(/[A-Z]+/g,s=>s.toLowerCase());
