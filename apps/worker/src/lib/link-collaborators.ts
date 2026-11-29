/**
 * Verify (and, if needed, find) a roster channel for a collaborator name the
 * LLM extracted. The model can hallucinate confident-but-wrong matches; this
 * layer re-checks the rawName against `channel.display_name` (and aliases) via
 * pg_trgm similarity before trusting it.
 *
 * Strategy:
 *   1. If the LLM suggested a channelId, score that specific row's name +
 *      aliases against the rawName. If it clears the threshold, accept.
 *   2. Otherwise pick the top-1 trigram match across all active channels and
 *      accept if it clears the threshold.
 *   3. Otherwise return null — caller stages the row as pending for human
 *      review.
 *
 * Threshold tuned empirically on a small VSpo sample. Trigram similarity is
 * conservative for short names — "Hal" / "Hal Shibuya" / "渋谷ハル" all
 * compare differently. Aliases (kana, romaji, nicknames) live in
 * `channel.aliases` already and are factored in.
 *
 * Beyond display names + aliases, we also score against the channel's
 * platform handles (YouTube, Twitch, X). VTubers' descriptions routinely
 * list collaborators as @-handles ("@hinanotachiba7", "@uruhaichinose")
 * which the LLM emits verbatim; trigram-matching those against display
 * names alone misses, so we widen the haystack to include the handles
 * themselves.
 */
import { sql } from 'drizzle-orm';
import {
  isAscii,
  normalizeForMatch,
  orgChannelSlugSqlList,
} from '@tsukimi/db';
import { shouldDropCollaboratorName } from './collaborator-filters';
import {isPreparedD1CollaboratorStore,type CollaboratorMatchDb} from './collaborator-match-store';

const ACCEPT_THRESHOLD = 0.40;

/** Strip a leading @ that the LLM occasionally keeps when copying an
 * `@handle` token from the description. Trigram works on the bare handle. */
function stripLeadingAt(raw: string): string {
  return raw.startsWith('@') ? raw.slice(1) : raw;
}

/**
 * Length floor for the substring shortcut in
 * {@link suggestedChannelContains}. ASCII needs ≥4 chars to avoid promoting
 * common fragments ("Hal" inside "Halloween", "Halal"); CJK / non-ASCII
 * allows ≥2 since CJK characters are individually distinctive — a 2-char
 * prefix like "胡桃" rarely collides across the roster.
 */
function isSubstringEligible(cleaned: string): boolean {
  if (cleaned.length === 0) return false;
  if (isAscii(cleaned)) return cleaned.length >= 4;
  return cleaned.length >= 2;
}

/**
 * True when `cleaned` occurs inside `haystack` at a position we are willing
 * to treat as the same name, rather than an accidental collision.
 *
 * For non-ASCII (CJK) names, plain containment stands: Japanese writes names
 * without separators, so "ノリアキ" legitimately sits mid-string inside
 * "鈴木ノリアキ (Suzuki Noriaki)" and there is no boundary to anchor to.
 *
 * For ASCII names we additionally require the occurrence to be *anchored* —
 * flush against the start or the end of the haystack, or against a
 * non-alphanumeric character on one side. An unanchored infix hit is what
 * produced every wrong external chip we have seen: "Astel" inside
 * "eliaSTELlaria", "Kine" inside "sakaKINEss", "Kira" inside "aKIRAdayooooo",
 * "kumi" inside "miuaKUMIya", "cosa" inside "roboCOSAn". Prefix and suffix
 * hits, by contrast, are overwhelmingly the real thing — a handle that
 * decorates the name ("k4sen" in "zzxk4sen", "Abaddon" in "AbaddonCh",
 * "crow" in "Vantacrow Bringer").
 *
 * A rejected name is not lost: it falls through to the trigram lane, and
 * failing that lands as unmatched-pending for review. Under-matching is the
 * safe failure here; a confidently wrong chip is not.
 */
export function hasAnchoredSubstring(cleaned: string, haystack: string): boolean {
  const needle = cleaned.toLowerCase();
  const hay = haystack.toLowerCase();
  if (!needle) return false;
  const alnum = /[\p{L}\p{N}]/u;
  let from = 0;
  for (;;) {
    const at = hay.indexOf(needle, from);
    if (at < 0) return false;
    if (!isAscii(needle)) return true;
    const before = hay.slice(Math.max(0, at - 1), at);
    const afterIdx = at + needle.length;
    const after = hay.slice(afterIdx, afterIdx + 1);
    if (!before || !after || !alnum.test(before) || !alnum.test(after)) {
      return true;
    }
    from = at + 1;
  }
}

/**
 * Discriminated union: a verified collaborator name resolved either to a
 * roster `channel` row or to an admin-approved `external_streamer` row.
 * Mutually exclusive — the schema's check constraint on
 * `stream_collaborator` blocks both being set at once, and the verifier
 * always returns the higher-priority lane (roster first, then external).
 */
type CollaboratorMatch =
  | { kind: 'roster'; channelId: string; score: number }
  | { kind: 'external'; externalStreamerId: string; score: number };

export async function verifyCollaboratorMatch(
  dbi: CollaboratorMatchDb,
  rawName: string,
  suggestedChannelId: string | null,
  /**
   * The host channel for the stream being classified. Excluded from every
   * lookup below so the LLM extracting a near-spelling of the host
   * ("Asume Sena" → matches Asumi Sena at trigram 0.69) can never resolve
   * back to the host's own row. The system prompt already tells the model
   * "Do NOT include the host channel itself" — this is the defensive layer
   * for when the model ignores that rule, which happens routinely on
   * romanised mis-spellings (`英リサ` vs `英リサ`, `Asumi` vs `Asume`, etc.).
   *
   * Optional for back-compat with any caller that legitimately doesn't
   * have a host context (none today, but defensive).
   */
  hostChannelId: string | null = null,
): Promise<CollaboratorMatch | null> {
  // Known-noise names (Japanese common words, scrim team tokens, VSpoEN
  // credit-block illustrator / music handles) never resolve to a real
  // collaborator. Drop before any DB query so we don't pollute the review
  // queue with rows the matcher would always leave unmatched.
  if (shouldDropCollaboratorName(rawName)) return null;

  const cleaned = stripLeadingAt(normalizeForMatch(rawName));
  if (!cleaned) return null;

  // 1. Verify a model-suggested id. Try a substring shortcut FIRST: pg_trgm
  //    structurally caps short CJK names below ACCEPT_THRESHOLD — "胡桃" vs
  //    alias "胡桃のあ" shares 2 of 6 trigrams = 0.333, never clears 0.40,
  //    no matter how confident the LLM is. When the cleaned rawName appears
  //    as a substring of the suggested channel's display_name or any alias,
  //    accept directly. The LLM saw the same display_name + aliases in the
  //    prompt, so a substring hit on the row the model picked is
  //    confirmation of its reasoning, not a hallucination guess.
  //
  //    If the LLM suggested the host channel itself, drop the suggestion
  //    rather than blindly accepting. The fall-through to the roster-wide
  //    trigram lookup likewise excludes the host below.
  if (suggestedChannelId && suggestedChannelId !== hostChannelId) {
    const substring = await suggestedChannelContains(dbi, suggestedChannelId, cleaned);
    if (substring) return substring;
    const verified = await scoreSpecificChannel(dbi, suggestedChannelId, cleaned);
    if (verified && verified.score >= ACCEPT_THRESHOLD) {
      return verified;
    }
  }

  // 2. Fall back to roster-wide top-1 trigram lookup. Includes aliases via
  //    a CROSS JOIN UNNEST so a kana/romaji alias can win over the canonical
  //    display_name. Host channel is excluded so a misspelling of the host
  //    name can't trigram-back to the host's own row.
  const fallback = await topTrigramMatch(dbi, cleaned, hostChannelId);
  if (fallback && fallback.score >= ACCEPT_THRESHOLD) {
    return fallback;
  }

  // 3. Substring shortcut against approved external_streamer rows — mirrors
  //    `suggestedChannelContains` for the roster lane. Trigram structurally
  //    underscores CJK short names against display_names that have a
  //    parenthetical romanization appended ("鈴木ノリアキ (Suzuki Noriaki)"
  //    scores similarity 0.333 against "鈴木ノリアキ" — below the 0.40
  //    threshold), so the trigram-only fallback in step 4 misses them.
  //    Substring containment catches the case before falling through.
  const externalSubstring = await topExternalSubstringMatch(
    dbi,
    cleaned,
    hostChannelId,
  );
  if (externalSubstring) return externalSubstring;

  // 4. Fall back to the approved `external_streamer` roster. Catches names
  //    the LLM extracts that aren't in the VSPO roster but ARE a known
  //    external talent the admin previously approved (Kamito, k4sen, …).
  //    Without this, every such mention lands as unmatched-pending and the
  //    Bug-B watch-page filter hides it — the chip strip on a stream that
  //    mentions Kamito by name (no URL in the description) renders empty
  //    even though we have a perfectly good external_streamer row for him.
  //
  //    Same trigram threshold as the roster lane. Aliases on external_streamer
  //    (e.g. `['かみと','カミト']` on Kamito's row) close the script-mismatch
  //    gap where romaji `display_name` can't trigram-match a JP rawName.
  return await topExternalTrigramMatch(dbi, cleaned, hostChannelId);
}

/**
 * Substring shortcut for the LLM-suggested path. Returns a score-1.0 match
 * when `cleaned` is contained inside the suggested channel's display_name or
 * any alias. Gated on {@link isSubstringEligible} so short ASCII fragments
 * can't promote a channel by accident, and on the org-channel blocklist so
 * we don't ride this path into an official account.
 *
 * Not used for the roster-wide fallback (`topTrigramMatch`) — there we have
 * no LLM signal that we want this specific channel, and a permissive
 * substring scan across the entire roster would pick up unrelated rows
 * (e.g. "あい" inside multiple aliases). Trigram + threshold stays the
 * authoritative path for the no-suggestion case.
 */
async function suggestedChannelContains(
  dbi: CollaboratorMatchDb,
  channelId: string,
  cleaned: string,
): Promise<CollaboratorMatch | null> {
  if (!isSubstringEligible(cleaned)) return null;
  const rows = isPreparedD1CollaboratorStore(dbi) ? await dbi.containsChannel(channelId, cleaned) : (await dbi.execute(sql`
    SELECT c.id
    FROM channel c
    WHERE c.id = ${channelId}::uuid
      AND c.slug NOT IN ${sql.raw(orgChannelSlugSqlList())}
      AND (
        position(lower(${cleaned}) IN lower(c.display_name)) > 0
        OR EXISTS (
          SELECT 1 FROM unnest(c.aliases) AS a
          WHERE position(lower(${cleaned}) IN lower(a)) > 0
        )
      )
  `)) as Array<{ id: string }>;
  const row = rows[0];
  if (!row) return null;
  return { kind: 'roster', channelId: row.id, score: 1.0 };
}

/**
 * Build the per-channel "score against rawName" expression. Compares against
 * display_name, aliases, slug, x_handle, sub_x_handle, and every
 * platform_handle on channel_platform_link. All handles get a leading "@"
 * stripped before comparison so the LLM's "@hinanotachiba7" matches a stored
 * "hinanotachiba7" cleanly.
 *
 * Inlined as raw SQL because GREATEST + similarity + array unnest don't
 * compose nicely through the Drizzle expression builder.
 */
function scoreExpr(rawName: string) {
  return sql`GREATEST(
    similarity(c.display_name, ${rawName}),
    COALESCE(similarity(c.slug, ${rawName}), 0),
    COALESCE(similarity(REGEXP_REPLACE(c.x_handle, '^@', ''), ${rawName}), 0),
    COALESCE(similarity(REGEXP_REPLACE(c.sub_x_handle, '^@', ''), ${rawName}), 0),
    COALESCE(
      (SELECT MAX(similarity(a, ${rawName})) FROM unnest(c.aliases) AS a),
      0
    ),
    COALESCE(
      (SELECT MAX(similarity(REGEXP_REPLACE(cpl.platform_handle, '^@', ''), ${rawName}))
       FROM channel_platform_link cpl
       WHERE cpl.channel_id = c.id AND cpl.platform_handle IS NOT NULL),
      0
    )
  )::float`;
}

async function scoreSpecificChannel(
  dbi: CollaboratorMatchDb,
  channelId: string,
  rawName: string,
): Promise<CollaboratorMatch | null> {
  const rows = isPreparedD1CollaboratorStore(dbi) ? await dbi.scoreChannel(channelId, rawName) : (await dbi.execute(sql`
    SELECT c.id, ${scoreExpr(rawName)} AS score
    FROM channel c
    WHERE c.id = ${channelId}::uuid
      AND c.slug NOT IN ${sql.raw(orgChannelSlugSqlList())}
  `)) as Array<{ id: string; score: number | string }>;
  const row = rows[0];
  if (!row) return null;
  return { kind: 'roster', channelId: row.id, score: Number(row.score) };
}

async function topTrigramMatch(
  dbi: CollaboratorMatchDb,
  rawName: string,
  hostChannelId: string | null = null,
): Promise<CollaboratorMatch | null> {
  // Excluding the host channel here (not just at the call-site post-check)
  // matters because the host's display name + aliases could otherwise
  // outscore a legitimate non-host match: a misspelled "Asume Sena" near
  // a real "Asumi Sena Fans" alt account would still surface the host's
  // row at the top, masking the legitimate one. Filtering before ORDER BY
  // lets the second-best row win cleanly when the LLM intends a different
  // person.
  const hostClause = hostChannelId
    ? sql`AND c.id <> ${hostChannelId}::uuid`
    : sql``;
  const rows = isPreparedD1CollaboratorStore(dbi) ? await dbi.topChannel(rawName, hostChannelId) : (await dbi.execute(sql`
    SELECT c.id, ${scoreExpr(rawName)} AS score
    FROM channel c
    WHERE c.is_active = true
      AND c.slug NOT IN ${sql.raw(orgChannelSlugSqlList())}
      ${hostClause}
    ORDER BY score DESC
    LIMIT 1
  `)) as Array<{ id: string; score: number | string }>;
  const row = rows[0];
  if (!row) return null;
  return { kind: 'roster', channelId: row.id, score: Number(row.score) };
}

/**
 * Substring shortcut against approved `external_streamer` rows — mirrors
 * {@link suggestedChannelContains} on the roster lane.
 *
 * The trigram fallback in {@link topExternalTrigramMatch} structurally
 * misses CJK short names whose stored display_name has a parenthetical
 * romanization tacked on ("鈴木ノリアキ (Suzuki Noriaki)" only scores
 * 0.333 against rawName "鈴木ノリアキ — three of nine display_name
 * trigrams overlap), and we don't want to lower the global threshold
 * because the same drop would let unrelated names cross. Substring
 * containment is the safer pre-check — but only where the containment is
 * *anchored*. Curated fields do not make an accidental collision
 * impossible: a bare `position() > 0` scan over the whole approved roster
 * chipped "Astel" as EliaStellaria, "Kine" as Sakaki Ness, "Kira" as
 * RCあきら, "kumi" as MiuAkumiya and "cosa" as Roboco-san, each purely
 * because the name sat mid-word inside an unrelated handle. See
 * {@link hasAnchoredSubstring} for the boundary rule that filters those out.
 *
 * Gated on {@link isSubstringEligible} so short ASCII fragments can't
 * promote unrelated rows ("Hal" inside "Halloween" etc.); CJK ≥ 2 chars
 * is allowed because CJK characters are individually distinctive.
 *
 * Same host-self exclusion as {@link topExternalTrigramMatch}.
 */
async function topExternalSubstringMatch(
  dbi: CollaboratorMatchDb,
  cleaned: string,
  hostChannelId: string | null = null,
): Promise<CollaboratorMatch | null> {
  if (!isSubstringEligible(cleaned)) return null;
  const hostClause = hostChannelId
    ? sql`AND lower(REGEXP_REPLACE(COALESCE(es.platform_handle, ''), '^@', '')) NOT IN (
        SELECT lower(REGEXP_REPLACE(cpl.platform_handle, '^@', ''))
        FROM channel_platform_link cpl
        WHERE cpl.channel_id = ${hostChannelId}::uuid
          AND cpl.platform_handle IS NOT NULL
      )`
    : sql``;
  // Fetch the candidate rows the containment prefilter admits, then apply
  // the anchoring rule in JS — the boundary test needs per-field inspection
  // and a regex built from `cleaned` would have to escape whatever
  // metacharacters a raw name carries ("La+ Darknesss", "dtto.").
  //
  // Best-first, not first-found: a row whose name IS the needle (exact,
  // case-insensitive, trimmed, on any field) must beat a row that merely
  // contains it anchored ("Kamito" vs a "KamitoCh" handle on someone else's
  // row). The SQL sorts exact hits first so the LIMIT can never page one
  // out behind twenty anchored-but-inexact rows, then by id so a
  // multi-candidate name still resolves deterministically; the JS pass
  // re-applies the same preference so it doesn't depend on the row order
  // the executor hands back.
  const rows = isPreparedD1CollaboratorStore(dbi) ? await dbi.externalSubstring(cleaned, hostChannelId) : (await dbi.execute(sql`
    SELECT es.id, es.display_name, es.raw_name, es.aliases
    FROM external_streamer es
    WHERE es.review_status = 'approved'
      AND (
        position(lower(${cleaned}) IN lower(es.display_name)) > 0
        OR position(lower(${cleaned}) IN lower(es.raw_name)) > 0
        OR EXISTS (
          SELECT 1 FROM unnest(es.aliases) AS a
          WHERE position(lower(${cleaned}) IN lower(a)) > 0
        )
      )
      ${hostClause}
    ORDER BY COALESCE(
        lower(btrim(es.display_name)) = lower(btrim(${cleaned}))
        OR lower(btrim(es.raw_name)) = lower(btrim(${cleaned}))
        OR EXISTS (
          SELECT 1 FROM unnest(es.aliases) AS a
          WHERE lower(btrim(a)) = lower(btrim(${cleaned}))
        ),
        false
      ) DESC,
      es.id
    LIMIT 20
  `)) as Array<{
    id: string;
    display_name: string | null;
    raw_name: string | null;
    aliases: string[] | null;
  }>;
  const needle = cleaned.trim().toLowerCase();
  let anchoredId: string | null = null;
  for (const row of rows) {
    const fields = [row.display_name, row.raw_name, ...(row.aliases ?? [])].filter(
      (f): f is string => typeof f === 'string' && f.length > 0,
    );
    if (fields.some((f) => f.trim().toLowerCase() === needle)) {
      return { kind: 'external', externalStreamerId: row.id, score: 1.0 };
    }
    if (anchoredId === null && fields.some((f) => hasAnchoredSubstring(cleaned, f))) {
      anchoredId = row.id;
    }
  }
  return anchoredId === null
    ? null
    : { kind: 'external', externalStreamerId: anchoredId, score: 1.0 };
}

/**
 * Top-1 trigram lookup across approved `external_streamer` rows. Scored
 * against display_name, raw_name, the platform_handle, and the aliases
 * array (where curated JP/EN cross-script forms live).
 *
 * Pending external_streamer rows are skipped — they haven't been
 * sanity-checked by an admin and could carry a misleading display_name /
 * handle. Once an admin promotes the row, future LLM mentions auto-resolve.
 *
 * Host-self exclusion (defence-in-depth): migrations 0024/0026 prevent a
 * registered host channel from also living in `external_streamer`, but we
 * mirror `topTrigramMatch`'s host-exclusion pattern anyway so a future
 * data-import regression can't silently chip a host as its own collaborator.
 * We exclude any external_streamer whose lowercased `platform_handle` (with
 * leading "@" stripped) matches a handle registered to the host on
 * `channel_platform_link`.
 */
async function topExternalTrigramMatch(
  dbi: CollaboratorMatchDb,
  rawName: string,
  hostChannelId: string | null = null,
): Promise<CollaboratorMatch | null> {
  const hostClause = hostChannelId
    ? sql`AND lower(REGEXP_REPLACE(COALESCE(es.platform_handle, ''), '^@', '')) NOT IN (
        SELECT lower(REGEXP_REPLACE(cpl.platform_handle, '^@', ''))
        FROM channel_platform_link cpl
        WHERE cpl.channel_id = ${hostChannelId}::uuid
          AND cpl.platform_handle IS NOT NULL
      )`
    : sql``;
  const rows = isPreparedD1CollaboratorStore(dbi) ? await dbi.topExternal(rawName, hostChannelId) : (await dbi.execute(sql`
    SELECT es.id, GREATEST(
      COALESCE(similarity(es.display_name, ${rawName}), 0),
      COALESCE(similarity(es.raw_name, ${rawName}), 0),
      COALESCE(similarity(REGEXP_REPLACE(es.platform_handle, '^@', ''), ${rawName}), 0),
      COALESCE(
        (SELECT MAX(similarity(a, ${rawName})) FROM unnest(es.aliases) AS a),
        0
      )
    )::float AS score
    FROM external_streamer es
    WHERE es.review_status = 'approved'
      ${hostClause}
    ORDER BY score DESC
    LIMIT 1
  `)) as Array<{ id: string; score: number | string }>;
  const row = rows[0];
  if (!row) return null;
  const score = Number(row.score);
  if (score < ACCEPT_THRESHOLD) return null;
  return { kind: 'external', externalStreamerId: row.id, score };
}
