/**
 * Collab-detection roster lookup.
 *
 * VTubers conventionally write co-streamers' channel URLs / @handles in the
 * stream description, so the description-scanning surfaces (collaborator
 * chips, multi-view suggestions) need a table of every approved channel's
 * identifiers (YouTube ID, @handle, Twitch login, slug, displayName) —
 * small (~30-100 rows), cached 5 min. Matching itself lives in
 * @tsukimi/db (`chipTokenMatches` / `collabHaystack`) so the worker's
 * reverse-mention linker and the web app agree.
 */
import { cachedQuery } from '@/lib/cached-query';
import {
  isAscii,
  getDb,
  channel,
  channelPlatformLink,
  eq,
  isCollabAliasTokenEligible,
  visibleChannel,
} from '@tsukimi/db';
import { skipBuildTimeQuery } from '@/lib/db/build-time';
import { getNativeWebStore } from '@/lib/db/native-web-context';
import { createD1CoreStreamReadStore } from './d1-core-read-store';

interface ChannelTokens {
  channelId: string;
  /** URL-safe slug — used to build the channel page link for synthetic chips. */
  slug: string;
  /** Display name — used as the chip label when the LLM didn't extract a rawName. */
  displayName: string;
  /** Avatar URL for the chip avatar. */
  avatarUrl: string | null;
  /** Lowercased tokens that uniquely identify this channel in a description. */
  tokens: string[];
  /**
   * Stricter subset of {@link tokens} for surfaces that render the
   * channel's identity (chip strip), not just a count. ASCII tokens must
   * be ≥4 chars so common English fragments ("met", "ema") don't promote a
   * channel onto the chip strip via accidental substring hits inside
   * sponsor copy or boilerplate. CJK tokens stay at ≥3 so curated
   * nicknames like "はなび" continue to fire. Display-name tokens are
   * excluded — they're useful for counts (legacy behavior) but routinely
   * collide with generic words.
   */
  chipTokens: string[];
}

interface CollabLookup {
  channels: ChannelTokens[];
}

/**
 * Push a token into both the broad `tokens` list (for the count pill) and
 * the stricter `chipTokens` list (for surfaces that render channel
 * identity). Identity surfaces reject pure-ASCII tokens shorter than 4
 * chars so common 3-char English fragments don't promote a channel onto a
 * chip strip via accidental substring hits.
 *
 * Hoisted above {@link loadCollabLookup} so the Next/Turbopack module-
 * level rewrite (it lifts `unstable_cache` callbacks into top-level
 * factories) sees `pushBoth` already bound when it evaluates the lookup.
 * A function declaration after the call site works at JS-spec level but
 * not after Turbopack's transform.
 */
function pushBoth(entry: ChannelTokens, token: string): void {
  entry.tokens.push(token);
  if (isAscii(token)) {
    if (token.length >= 4) entry.chipTokens.push(token);
  } else {
    entry.chipTokens.push(token);
  }
}

/**
 * Chip-quality token matching. Lives in @tsukimi/db so the worker's
 * reverse-mention linker and the web app's Source C fallbacks share one
 * implementation — see packages/db/src/collab-footer.ts, which also holds
 * the team-roster footer detector (`hasRosterFooterPattern`) every
 * description-reading surface must gate on.
 */
export {
  chipTokenMatches,
  collabHaystack,
  ORG_CHANNEL_SLUGS,
} from '@tsukimi/db';

/**
 * Build the (channelId, tokens) lookup table. The channel roster only
 * changes when an admin adds/edits/removes a channel — cached for 5 min so
 * the per-render cost on the filter page is a Map clone, not a Postgres
 * query.
 */
export const loadCollabLookup = cachedQuery(
  async (): Promise<CollabLookup> => {
    if (skipBuildTimeQuery()) return { channels: [] };
    const native = getNativeWebStore(createD1CoreStreamReadStore);
    const rows = native ? await native.collabRoster() : await getDb()
      .select({
        channelId: channel.id,
        slug: channel.slug,
        displayName: channel.displayName,
        avatarUrl: channel.avatarUrl,
        aliases: channel.aliases,
        platform: channelPlatformLink.platform,
        platformChannelId: channelPlatformLink.platformChannelId,
        platformHandle: channelPlatformLink.platformHandle,
      })
      .from(channel)
      .leftJoin(channelPlatformLink, eq(channelPlatformLink.channelId, channel.id))
      .where(visibleChannel);

    const byChannel = new Map<string, ChannelTokens>();
    for (const r of rows) {
      let entry = byChannel.get(r.channelId);
      if (!entry) {
        entry = {
          channelId: r.channelId,
          slug: r.slug,
          displayName: r.displayName,
          avatarUrl: r.avatarUrl,
          tokens: [],
          chipTokens: [],
        };
        // Always include slug + displayName as fallback tokens.
        const slugLower = r.slug.toLowerCase();
        pushBoth(entry, slugLower);
        // Display name often contains spaces / brand suffixes; use it carefully —
        // include only if it's at least 4 chars to avoid spurious matches.
        const dn = r.displayName.toLowerCase();
        if (dn.length >= 4) entry.tokens.push(dn);
        // Curated aliases (kana, romaji, nicknames). The shared eligibility
        // helper preserves the general length floor while allowing the tiny
        // reviewed set of two-character collab shorthand (e.g. つな / つむ).
        for (const a of r.aliases ?? []) {
          const t = a.trim().toLowerCase();
          if (isCollabAliasTokenEligible(r.slug, t)) {
            pushBoth(entry, t);
          }
        }
        byChannel.set(r.channelId, entry);
      }
      if (r.platform === 'youtube' && r.platformChannelId) {
        pushBoth(entry, r.platformChannelId.toLowerCase());
      }
      if (r.platformHandle) {
        // Add both the bare handle and the @-prefixed form, since members write
        // both styles ("@kaga_sumire" and "kaga_sumire" / "youtube.com/@x").
        const h = r.platformHandle.toLowerCase();
        pushBoth(entry, h);
        pushBoth(entry, '@' + h);
      }
    }

    // Drop empty entries (theoretically impossible since slug always pushes one
    // token, but defensive).
    return { channels: Array.from(byChannel.values()).filter((c) => c.tokens.length > 0) };
  },
  ['collab-lookup'],
  { revalidate: 300, tags: ['collab-lookup'] },
);
