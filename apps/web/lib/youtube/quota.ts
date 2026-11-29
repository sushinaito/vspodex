import { getDb, addYouTubeQuotaUsage, readYouTubeQuotaUnitsUsed, createYouTubeAdmission, withNativeStorageWork } from '@tsukimi/db';
import { currentNativeWebContext, getNativeWebStore } from '@/lib/db/native-web-context';
import { createNativeWebQuota } from './d1-quota';
import {
  makeQuotaUsageCache,
  resolveYouTubeDailyQuotaLimit,
  setYouTubeQuotaListener,
  setYouTubeQuotaAdmission,
  youtubeQuotaDay,
} from '@tsukimi/platform';

let quotaWired = false;

/**
 * Wire once, then choose the trusted request's ledger for each invocation.
 * The deployed default remains the shared PostgreSQL accounting.
 */
export function ensureYouTubeQuotaTracking() {
  if (quotaWired) return;
  setYouTubeQuotaListener(async (units, _op, apiKeySuffix) => {
    // Pacific day via the shared ledger writer in @tsukimi/db — the ON
    // CONFLICT key is (usage_date, api_key_suffix), so a UTC date here would
    // split one of Google's billing days across two rows.
    try {
      const native = getNativeWebStore(createNativeWebQuota);
      if (native) {
        await withNativeStorageWork(() => native.record(youtubeQuotaDay(), apiKeySuffix, units));
      } else {
        await addYouTubeQuotaUsage(getDb(), youtubeQuotaDay(), apiKeySuffix, units);
      }
    } catch {
      // Observability only; never fail the user request because quota logging failed.
    }
  });
  const postgres = createYouTubeAdmission(getDb, resolveYouTubeDailyQuotaLimit(process.env.YOUTUBE_DAILY_QUOTA_LIMIT));
  setYouTubeQuotaAdmission((request, signal) => (getNativeWebStore(createNativeWebQuota)?.admit ?? postgres)(request, signal));
  quotaWired = true;
}

/**
 * Fraction of the daily ceiling user-triggered spend is allowed to reach.
 *
 * Deliberately well below the worker's own throttle thresholds (0.8 →
 * 'live-only', 0.95 → 'stop', see apps/worker/src/lib/quota.ts): the worker's
 * job — live status, viewer counts, new-stream discovery — is what every
 * visitor sees, while a playlist import serves one signed-in user who can come
 * back tomorrow. Cutting user imports off at 60% leaves the poll loop a
 * reserve it can spend before it ever has to degrade itself.
 */
const USER_SPEND_CEILING_PCT = 0.6;

const usageCache = makeQuotaUsageCache({
  readUnitsUsed: (usageDate) => readYouTubeQuotaUnitsUsed(getDb(), usageDate),
  quotaDay: youtubeQuotaDay,
});

// Cache balances, never a request-bound native store. The namespace is trusted
// deployment configuration; evicting an old namespace only causes a fresh read.
const nativeUsageCaches = new Map<string, ReturnType<typeof makeQuotaUsageCache>>();
function selectedUsageCache() {
  const context = currentNativeWebContext();
  if (!context) return usageCache;
  const namespace = context.options.namespace;
  let cache = nativeUsageCaches.get(namespace);
  if (!cache) {
    cache = makeQuotaUsageCache({
      quotaDay: youtubeQuotaDay,
      readUnitsUsed: async day => {
        if (currentNativeWebContext()?.options.namespace !== namespace) throw Error('Native quota cache namespace mismatch');
        try { return await getNativeWebStore(createNativeWebQuota)!.read(day); }
        catch { return Infinity; }
      },
    });
    if (nativeUsageCaches.size >= 16) nativeUsageCaches.delete(nativeUsageCaches.keys().next().value!);
    nativeUsageCaches.set(namespace, cache);
  }
  return cache;
}

/**
 * Read-side complement to {@link ensureYouTubeQuotaTracking}: is there enough
 * of today's YouTube allowance left for a user-triggered call?
 *
 * The web runtime only ever *recorded* spend; nothing here read a ceiling, so
 * user-facing imports could eat the reserve the worker's poll loop needs and
 * push it into mode 'stop' for every visitor until Pacific midnight. The rate
 * limiter in lib/actions/playlists.ts caps how fast one profile can spend;
 * this caps how much the whole web surface may spend in aggregate.
 *
 * Unknown usage fails closed. The per-request committed admission remains the
 * hard concurrency boundary; this cached read is an earlier feature throttle.
 *
 * Usage is cached for 30s and keyed on the Pacific quota date by
 * `makeQuotaUsageCache`, so the cache cannot hold a stale "exhausted"
 * verdict across Google's reset — same invalidation rule as the worker.
 */
export async function hasYouTubeQuotaHeadroom(
  reservePct = USER_SPEND_CEILING_PCT,
): Promise<boolean> {
  const { unitsUsed } = await selectedUsageCache().getUnitsUsed();
  // NOTE: YOUTUBE_DAILY_QUOTA_LIMIT must be set on Vercel too, not just on
  // Render and the GH Actions crons. Unset it now resolves to the project's
  // real 60000 ceiling rather than Google's 10000 default (see
  // packages/platform/src/youtube/quota-limit.ts), so a forgotten env var no
  // longer throttles imports 6x too early.
  const limit = resolveYouTubeDailyQuotaLimit(process.env.YOUTUBE_DAILY_QUOTA_LIMIT);
  return unitsUsed < limit * reservePct;
}
