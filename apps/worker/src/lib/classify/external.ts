import {
  channel,
  channelPlatformLink,
  eq,
  sql,
  streamCollaborator,
} from '@tsukimi/db';
import type { WorkerDb } from '../db';
import type { ClassifierRoster,ExternalDiscoveryResult,NativeClassifierIdentityStore } from './identity-store';
type IdentityDb = WorkerDb | NativeClassifierIdentityStore;
const isNative=(db:IdentityDb):db is NativeClassifierIdentityStore=>'classifierIdentityStorage' in db && db.classifierIdentityStorage==='d1';
import type { RosterEntry, ExternalEntry } from '../llm-classify-stream';
import type {
  ExtractedExternal,
  RosterHandleEntry,
} from '../extract-external-streamers';

// Roster + approved-external cache. The VSpo roster changes maybe weekly
// (debuts, graduations); the approved-external list grows when admins
// promote pending rows. Both feed the LLM prompt, so the TTL is the
// debounce that keeps every tick from re-querying without making the
// prompt go stale across admin edits.
//
// Dynamic by design: any change to channel.* or external_streamer.*
// (display_name, aliases, review_status, is_active) is picked up on the
// next refresh — no code edit needed when curating the lists.
const ROSTER_TTL_MS = 5 * 60 * 1000;
const rosterCache = new WeakMap<object,{loadedAt:number;value:ClassifierRoster}>();
const rosterLoads = new WeakMap<object,Promise<ClassifierRoster>>();

/**
 * Fetch the stream thumbnail and convert it to the base64 inline-data
 * format Gemini expects. Returns null on any failure (404, oversized,
 * fetch error) — classification falls through to text-only, which is
 * still the dominant signal.
 *
 * Vision is a tie-breaker, not a requirement: when the title/description
 * is enough (the ~90% case) the thumbnail adds latency without changing
 * the answer. We pay the fetch + base64 cost regardless because guessing
 * which streams "need" vision is harder than just sending it.
 *
 * Hard ceiling: 2 MB after base64 inflation. Gemini's inline_data limit
 * is 20 MB but most thumbs are 30-300 KB; anything wildly over 2 MB is
 * suspicious (corrupted CDN copy, oversized custom upload) and gets
 * dropped rather than sent.
 */
const THUMBNAIL_TIMEOUT_MS = 10_000;
const THUMBNAIL_MAX_BYTES = 2 * 1024 * 1024;

export async function fetchThumbnail(
  thumbnailUrl: string | null,
): Promise<{ data: string; mimeType: string } | null> {
  if (!thumbnailUrl) return null;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), THUMBNAIL_TIMEOUT_MS);
    try {
      const res = await fetch(thumbnailUrl, { signal: controller.signal });
      if (!res.ok) return null;
      const contentType = res.headers.get('content-type') ?? 'image/jpeg';
      if (!contentType.startsWith('image/')) return null;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength > THUMBNAIL_MAX_BYTES) return null;
      return { data: buf.toString('base64'), mimeType: contentType };
    } finally {
      clearTimeout(timeout);
    }
  } catch {
    // Network errors / aborts are non-fatal — text-only classification
    // still runs.
    return null;
  }
}

export async function loadRoster(dbi:IdentityDb):Promise<ClassifierRoster> {
  const now=Date.now(),cached=rosterCache.get(dbi);
  if(cached && now-cached.loadedAt<ROSTER_TTL_MS)return cached.value;
  const pending=rosterLoads.get(dbi);
  if(pending)return pending;
  const load=(async()=>{
    const value=isNative(dbi)?await dbi.loadRoster():await loadPostgresRoster(dbi);
    rosterCache.set(dbi,{loadedAt:now,value});
    return value;
  })();
  rosterLoads.set(dbi,load);
  try{return await load;}finally{rosterLoads.delete(dbi);}
}

async function loadPostgresRoster(dbi:WorkerDb):Promise<ClassifierRoster> {
  const rows = await dbi
    .select({
      channelId: channel.id,
      displayName: channel.displayName,
      aliases: channel.aliases,
    })
    .from(channel)
    .where(eq(channel.isActive, true));
  // Separate query for the handle/channel-id list used by the external
  // streamer extractor's roster-filter. Joining handles into the prompt
  // roster would change RosterEntry's shape (and the prompt) for no win;
  // the extractor only cares about platform identifiers, not display names.
  const handleRows = (await dbi
    .select({
      platform: channelPlatformLink.platform,
      platformChannelId: channelPlatformLink.platformChannelId,
      platformHandle: channelPlatformLink.platformHandle,
    })
    .from(channelPlatformLink)
    .innerJoin(channel, eq(channel.id, channelPlatformLink.channelId))
    .where(eq(channel.isActive, true))) as Array<{
    platform: 'youtube' | 'twitch';
    platformChannelId: string | null;
    platformHandle: string | null;
  }>;
  const rosterHandles: RosterHandleEntry[] = handleRows.map((r) => ({
    platform: r.platform,
    handle: r.platformHandle ?? null,
    platformChannelId: r.platformChannelId ?? null,
  }));
  // Approved externals — fed to the LLM as a "Known external streamers"
  // section so it can snap cross-script transliterations (`ラトナ` → the
  // Ratna Petit row's alias list) to a form the post-LLM trigram verifier
  // can resolve. Only `review_status = 'approved'` rows surface; pending
  // rows are admin-queue noise and would dilute the prompt.
  //
  // Skip rows whose effective name (display_name OR raw_name fallback) is
  // empty so the prompt never carries a dangling "(aka …)" with no anchor.
  // Ordered by display_name for prompt stability across reloads — the
  // same DB state produces the same prompt bytes.
  const externalRows = (await dbi.execute(sql`
    SELECT COALESCE(display_name, raw_name) AS "displayName",
           aliases AS aliases
    FROM external_streamer
    WHERE review_status = 'approved'
      AND COALESCE(display_name, raw_name) IS NOT NULL
      AND TRIM(COALESCE(display_name, raw_name)) <> ''
    ORDER BY LOWER(COALESCE(display_name, raw_name))
  `)) as Array<{ displayName: string; aliases: string[] | null }>;
  const externals: ExternalEntry[] = externalRows.map((r) => ({
    displayName: r.displayName,
    aliases: r.aliases ?? null,
  }));
  return { roster: rows, rosterHandles, externals };
}


export async function loadHostHandles(dbi:IdentityDb,channelId:string):Promise<Set<string>> {
  if(isNative(dbi))return dbi.loadHostHandles(channelId);
  const rows=(await dbi.execute(sql`
    SELECT lower(regexp_replace(platform_handle, '^@', '')) AS h
    FROM channel_platform_link
    WHERE channel_id = ${channelId}::uuid AND platform_handle IS NOT NULL
  `)) as Array<{h:string}>;
  return new Set(rows.map(r=>r.h));
}

/** The classifier keeps each discovered external in an independent atomic
 * identity+chip transaction; provider demand is emitted only after commit. */
export async function discoverExternalCollaborator(dbi:IdentityDb,ext:ExtractedExternal,hostStreamId:string):Promise<ExternalDiscoveryResult> {
  if(isNative(dbi))return dbi.discover(ext,hostStreamId);
  return dbi.transaction(async (tx:WorkerDb)=>{
    const inserted=await upsertExternalStreamer(tx,ext,hostStreamId);
    const stub=await tx.insert(streamCollaborator).values({
      streamId:hostStreamId,rawName:ext.rawName,matchedChannelId:null,
      externalStreamerId:inserted.id,matchScore:null,confidence:1,
      reviewStatus:'pending',source:'regex',
    }).onConflictDoNothing({target:[streamCollaborator.streamId,streamCollaborator.rawName]}).returning({id:streamCollaborator.id});
    const status=(await tx.execute(sql`SELECT review_status FROM external_streamer WHERE id=${inserted.id}::uuid`)) as Array<{review_status:string}>;
    return {...inserted,linked:stub.length>0,approved:status[0]?.review_status==='approved'};
  });
}

/**
 * Upsert an external_streamer row keyed by (platform_handle) or
 * (platform_channel_id), depending on which the extractor captured. Uses
 * raw SQL because Drizzle's `.onConflictDoUpdate` doesn't compose with
 * partial-unique indexes — the ON CONFLICT target needs to name the
 * predicate, which the ORM doesn't surface.
 *
 * Returns the row id and its `first_seen_stream_id` so the caller can
 * tell whether THIS classification call is the row's first sighting (and
 * whether to bump the "discovered" counter in the tick result).
 */
export async function upsertExternalStreamer(
  tx: WorkerDb,
  ext: ExtractedExternal,
  hostStreamId: string,
): Promise<{ id: string; firstSeenStreamId: string | null }> {
  // A URL naming a known identity's OTHER platform routes to that row instead
  // of minting a duplicate: `youtube.com/@k4sen_yt` in a description is the
  // Twitch-primary k4sen, whose YouTube lives in the secondary slot. The
  // primary-slot INSERT … ON CONFLICT below can't see those columns, so check
  // them first — one lookup on the partial-unique indexes.
  const viaSecondary = await findBySecondarySlot(tx, ext);
  if (viaSecondary) {
    await tx.execute(sql`
      UPDATE external_streamer SET updated_at = now() WHERE id = ${viaSecondary.id}::uuid
    `);
    return viaSecondary;
  }
  if (ext.platformHandle) {
    const rows = (await tx.execute(sql`
      INSERT INTO external_streamer
        (raw_name, platform, channel_url, platform_handle, first_seen_stream_id)
      VALUES
        (${ext.rawName}, ${ext.platform}, ${ext.channelUrl}, ${ext.platformHandle}, ${hostStreamId}::uuid)
      ON CONFLICT (lower(platform_handle)) WHERE platform_handle IS NOT NULL
      DO UPDATE SET updated_at = now()
      RETURNING id, first_seen_stream_id
    `)) as Array<{ id: string; first_seen_stream_id: string | null }>;
    const row = rows[0];
    if (!row) throw new Error('external_streamer upsert returned no row');
    return { id: row.id, firstSeenStreamId: row.first_seen_stream_id };
  }
  if (ext.platformChannelId) {
    const rows = (await tx.execute(sql`
      INSERT INTO external_streamer
        (raw_name, platform, channel_url, platform_channel_id, first_seen_stream_id)
      VALUES
        (${ext.rawName}, ${ext.platform}, ${ext.channelUrl}, ${ext.platformChannelId}, ${hostStreamId}::uuid)
      ON CONFLICT (lower(platform_channel_id)) WHERE platform_channel_id IS NOT NULL
      DO UPDATE SET updated_at = now()
      RETURNING id, first_seen_stream_id
    `)) as Array<{ id: string; first_seen_stream_id: string | null }>;
    const row = rows[0];
    if (!row) throw new Error('external_streamer upsert returned no row');
    return { id: row.id, firstSeenStreamId: row.first_seen_stream_id };
  }
  // Fallback: rare path where the regex captured something without a
  // canonical id. Dedup by raw_name.
  const rows = (await tx.execute(sql`
    INSERT INTO external_streamer
      (raw_name, platform, channel_url, first_seen_stream_id)
    VALUES
      (${ext.rawName}, ${ext.platform}, ${ext.channelUrl}, ${hostStreamId}::uuid)
    ON CONFLICT (lower(raw_name))
    DO UPDATE SET updated_at = now()
    RETURNING id, first_seen_stream_id
  `)) as Array<{ id: string; first_seen_stream_id: string | null }>;
  const row = rows[0];
  if (!row) throw new Error('external_streamer upsert returned no row');
  return { id: row.id, firstSeenStreamId: row.first_seen_stream_id };
}

/**
 * The identity whose SECONDARY slot is this extracted account, if any.
 * Platform-scoped: a Twitch login that happens to spell a YouTube handle is
 * a different account.
 */
async function findBySecondarySlot(
  tx: WorkerDb,
  ext: ExtractedExternal,
): Promise<{ id: string; firstSeenStreamId: string | null } | null> {
  if (!ext.platformHandle && !ext.platformChannelId) return null;
  const rows = (await tx.execute(sql`
    SELECT id, first_seen_stream_id
    FROM external_streamer
    WHERE secondary_platform = ${ext.platform}
      AND (
        (${ext.platformHandle}::text IS NOT NULL
          AND lower(secondary_handle) = lower(${ext.platformHandle}))
        OR (${ext.platformChannelId}::text IS NOT NULL
          AND lower(secondary_channel_id) = lower(${ext.platformChannelId}))
      )
    LIMIT 1
  `)) as Array<{ id: string; first_seen_stream_id: string | null }>;
  const row = rows[0];
  return row ? { id: row.id, firstSeenStreamId: row.first_seen_stream_id } : null;
}
