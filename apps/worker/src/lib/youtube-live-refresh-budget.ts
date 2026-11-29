import { sql, type SqlExecutor } from '@tsukimi/db';
import { getQuotaSnapshot, type QuotaSnapshot } from './quota';
import { nextGoogleQuotaResetIso } from './google-quota-day';
import { log } from './log';
import { isUnansweredDatabaseFailure } from './poll-early-retry';

export const YOUTUBE_LIVE_REFRESH_DAILY_UNITS = 5_000;
export const YOUTUBE_LIVE_REFRESH_MAX_PCT = 0.95;
// At most one YouTube slot: optional channel-id resolution (1), snapshot (3).
// Reserve the full bound before any upstream call; failures are not refunded.
export const YOUTUBE_LIVE_REFRESH_RESERVED_UNITS = 4;
export interface NativeYouTubeLiveRefreshStore {
  readonly refreshBudgetStorage:'d1';
  quotaSnapshot():Promise<QuotaSnapshot>;
  reserveRefresh(units:number,viewer:boolean):Promise<boolean>;
}
type RefreshDatabase=SqlExecutor|NativeYouTubeLiveRefreshStore;
/** `denied` is the budget's answer; `unavailable` means the storage could not
 * give one (its deadline, an unknown outcome) and the units may still have
 * been reserved. */
export type YoutubeLiveRefreshAnswer = 'admitted' | 'denied' | 'unavailable';
type Deferral = { until: number; answer: Exclude<YoutubeLiveRefreshAnswer, 'admitted'> };
/** A denial holds its lane for five minutes. Storage that could not answer
 * holds it for one (Oct 23: a 1 s D1 commit deadline is a blip, and a live
 * drain claim waiting out its 3-minute lease must find the store asked again). */
const DENIED_DEFER_MS = 5 * 60_000;
const UNAVAILABLE_DEFER_MS = 60_000;
let deniedUntil = new WeakMap<RefreshDatabase, Partial<Record<'viewer' | 'event', Deferral>>>();

export function resetYoutubeLiveRefreshBudget(): void {
  deniedUntil = new WeakMap();
}

/** `signal`, when given, is the caller's own cancellation (the pass abort or
 * the admission's deadline). A cancellation is not a quota answer: once it
 * has fired, the call throws instead of answering, and neither the denial
 * cache nor the ledger is touched — a reservation the storage may have
 * committed meanwhile is the caller's to wait out, never refunded here. A
 * storage failure without a cancellation still defers the lane: a store that
 * could not answer is `unavailable` for a minute, any other error `denied`. */
export async function reserveYoutubeLiveRefresh(dbi: RefreshDatabase, units = YOUTUBE_LIVE_REFRESH_RESERVED_UNITS, viewer = false, signal?: AbortSignal): Promise<YoutubeLiveRefreshAnswer> {
  if (![1,4].includes(units)) throw new RangeError('YouTube live refresh reserves one known-video unit or four discovery units');
  const now = Date.now();
  const lane = viewer ? 'viewer' : 'event';
  const cancelled = () => {
    if (!signal?.aborted) return;
    throw signal.reason instanceof Error ? signal.reason : new DOMException('YouTube live refresh admission cancelled', 'AbortError');
  };
  // A cancelled call answers nothing, not even a cached denial.
  cancelled();
  const cached = deniedUntil.get(dbi)?.[lane];
  if (cached && cached.until > now) return cached.answer;
  const defer = (answer: Deferral['answer']) => deniedUntil.set(dbi, { ...deniedUntil.get(dbi), [lane]: { answer, until: Math.min(
    now + (answer === 'denied' ? DENIED_DEFER_MS : UNAVAILABLE_DEFER_MS), Date.parse(nextGoogleQuotaResetIso(now)),
  ) } });
  try {
    // Uses the existing 30-second shared ledger cache; unknown usage fails closed.
    const quota = await ('refreshBudgetStorage' in dbi ? dbi.quotaSnapshot() : getQuotaSnapshot());
    cancelled();
    // Live-collaborator resolution remains eligible in the 80–95% live-only band.
    if (!['normal', 'live-only'].includes(quota.mode) || !Number.isFinite(quota.pct)
      || quota.pct >= YOUTUBE_LIVE_REFRESH_MAX_PCT) {
      defer('denied');
      return 'denied';
    }
    const admitted = 'refreshBudgetStorage' in dbi
      ? await dbi.reserveRefresh(units,viewer)
      : ((await dbi.execute(sql`SELECT reserve_external_refresh('youtube',${units},${viewer}) AS admitted`)) as Array<{admitted:boolean}>)[0]?.admitted===true;
    cancelled();
    if (!admitted) defer('denied');
    return admitted ? 'admitted' : 'denied';
  } catch (err) {
    // A cancelled call (its query cancelled with it, or its own check above)
    // answers nothing: no deferral, no cached denial for the next caller.
    if (signal?.aborted) throw err;
    // Only a store that could not answer is `unavailable`; an error that
    // would only repeat is a refusal, with its five minutes.
    const answer = isUnansweredDatabaseFailure(err) ? 'unavailable' : 'denied';
    defer(answer);
    log.warn('external-refresh: YouTube live budget unavailable; deferring scans', {
      error: err instanceof Error ? err.message : String(err),
    });
    return answer;
  }
}

/** The scans that skip on any answer but admitted. */
export async function admitYoutubeLiveRefresh(dbi: RefreshDatabase, units = YOUTUBE_LIVE_REFRESH_RESERVED_UNITS, viewer = false, signal?: AbortSignal): Promise<boolean> {
  return await reserveYoutubeLiveRefresh(dbi, units, viewer, signal) === 'admitted';
}
