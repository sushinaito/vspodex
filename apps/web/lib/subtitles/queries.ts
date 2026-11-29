/**
 * Read-side queries for translated subtitle tracks (subtitle_track) and the
 * local pipeline's job state (subtitle_job_status).
 * Pure data layer, mirroring lib/streams/queries.ts conventions.
 */
import { getDb, subtitleTrack, subtitleJobStatus, sql, withNativeStorageWork } from '@tsukimi/db';
import { currentNativeWebContext, getNativeWebStore } from '@/lib/db/native-web-context';
import { createD1SubtitleKeyStore } from './d1-key-store';
import { skipBuildTimeQuery } from '@/lib/db/build-time';
const TTL_MS = 5 * 60000;
interface SubtitleKeySets {
    /** `${platform}:${platformVideoId}` keys with a published zh-Hant track. */
    tracks: string[];
    /** Keys the local pipeline is queued for / working on (no track yet). */
    jobs: string[];
}
const EMPTY: SubtitleKeySets = { tracks: [], jobs: [] };
interface Memo {
    cached: {
        sets: SubtitleKeySets;
        at: number;
    } | null;
    inFlight: Promise<SubtitleKeySets> | null;
}
const postgresMemo: Memo = { cached: null, inFlight: null };
const nativeMemos = new Map<string, Memo>();
function selectedMemo(): Memo | null {
    const context = currentNativeWebContext();
    if (!context)
        return postgresMemo;
    const namespace = context.options.namespace;
    let memo = nativeMemos.get(namespace);
    if (!memo) {
        if (nativeMemos.size >= 16) {
            const idle = [...nativeMemos].find(([, v]) => !v.inFlight);
            if (!idle)
                return null;
            nativeMemos.delete(idle[0]);
        }
        memo = { cached: null, inFlight: null };
        nativeMemos.set(namespace, memo);
    }
    return memo;
}
/**
 * One memoized fetch serves the 中文字幕 badge AND the "subtitles coming"
 * pill on every stream card of every feed page. Both tables are tiny (one
 * row per backfilled stream / per queued candidate), so a per-instance copy
 * costs a few hundred bytes.
 *
 * Deliberately a plain in-process memo rather than `unstable_cache`. Every
 * caller reaches this through `withSubtitleFlags`, which runs INSIDE the
 * `unstable_cache` callbacks of `listChannelStreams` / `listLiveStreams` /
 * etc. Nesting one `unstable_cache` inside another is the documented hazard
 * that hung `/watch` until the 300s function timeout: on a cold outer entry
 * the inner lookup never settled, so the Suspense boundary never resolved,
 * the response stream never closed, and each request burned a full function
 * slot for five minutes. Because the worker invalidates the `streams` tag
 * every ~30s via /api/internal/revalidate, the outer entry was essentially
 * always cold in production, so this fired on nearly every render.
 *
 * `inFlight` collapses the concurrent cold-start callers (three per watch
 * render) onto one round of queries. The 5-min TTL keeps a fresh backfill's
 * badge (or a newly queued stream's pill) appearing without a deploy; the
 * cost of the memo being per-instance rather than shared is that a change
 * can take up to TTL_MS to appear on every instance, which matches the
 * previous behaviour.
 *
 * The jobs select ignores rows older than 2 days: the runner sweeps those
 * itself when alive, but if the runner (the only writer) is dead for days,
 * frozen rows must not keep promising subtitles on card surfaces forever.
 *
 * Do NOT wrap this in `unstable_cache` again — see above.
 */
// How long a caller will wait on a cold fetch before rendering without
// badges. The 2026-08-24 outage taught the hard version of why this exists:
// this helper runs inside the cachedQuery callbacks of every list query, so
// an unsettled await here held EVERY cold page render hostage to the 300s
// function timeout, sitewide, masked only by CDN caches. Badges are
// decoration — a render must never wait long for them.
const RACE_MS = 4000;
async function fetchKeySets(memo: Memo): Promise<SubtitleKeySets> {
    const native = getNativeWebStore(createD1SubtitleKeyStore);
    const db = native ? null : getDb();
    // Strictly sequential, never Promise.all: these run inside cachedQuery
    // callbacks over a Supavisor transaction-mode pool, and issuing two
    // pipelined selects on that path is what wedged the connection in the
    // 2026-08-24 outage (a lone drizzle select on the same table from the
    // /api/subtitles route kept working throughout). The cutoff lives in SQL
    // so there is no parameter to disagree with the pooler about.
    const trackRows = native ? await native.tracks() : await db!
        .select({ platform: subtitleTrack.platform, videoId: subtitleTrack.platformVideoId })
        .from(subtitleTrack);
    const jobRows = native ? await native.jobs() : await db!
        .select({
        platform: subtitleJobStatus.platform,
        videoId: subtitleJobStatus.platformVideoId,
    })
        .from(subtitleJobStatus)
        .where(sql `${subtitleJobStatus.updatedAt} > now() - interval '2 days'`);
    const tracks = new Set(trackRows.map((r) => `${r.platform}:${r.videoId}`));
    const sets: SubtitleKeySets = {
        tracks: [...tracks],
        // A job row can coexist with a freshly published track for up to one
        // runner tick; the badge must win over the pill in that overlap.
        jobs: jobRows.map((r) => `${r.platform}:${r.videoId}`).filter((k) => !tracks.has(k)),
    };
    memo.cached = { sets, at: Date.now() };
    return sets;
}
export async function getSubtitleKeySets(): Promise<SubtitleKeySets> {
    if (skipBuildTimeQuery())
        return EMPTY;
    const memo = selectedMemo();
    if (!memo)
        return EMPTY;
    if (memo.cached && Date.now() - memo.cached.at < TTL_MS)
        return memo.cached.sets;
    if (!memo.inFlight) {
        memo.inFlight = withNativeStorageWork(() => fetchKeySets(memo))
            // Never let a transient read failure strip badges permanently: fall
            // back to the last good sets if we have them, otherwise "nothing".
            .catch(() => memo.cached?.sets ?? EMPTY)
            .finally(() => {
            memo.inFlight = null;
        });
    }
    // Cap the wait. If the fetch is slow (or wedged), this render goes out
    // without badges and the fetch keeps running in the background to warm the
    // memo for the next render — the correct degradation for decoration.
    const pending = memo.inFlight;
    return Promise.race([
        pending,
        new Promise<SubtitleKeySets>((resolve) => {
            const t = setTimeout(() => resolve(memo.cached?.sets ?? EMPTY), RACE_MS);
            // Don't hold the lambda's event loop open for a decoration timer.
            t.unref?.();
        }),
    ]);
}
