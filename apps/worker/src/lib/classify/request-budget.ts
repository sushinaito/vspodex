import { sql } from '@tsukimi/db';
import { isNativeClassifierStore, type ClassifierInputDb } from './input-store';
import { log } from '../log';
import { nextGoogleQuotaResetIso } from '../google-quota-day';
import { isClaudeModel } from '../llm-classify-stream';

/** Operational ceilings, not a claim about the provider's current allowance. */
export const PRIMARY_REQUESTS_PER_DAY = 500;
export const FALLBACK_REQUESTS_PER_DAY = 1500;
/** Notice an operator's verified correction without retrying on every tick. */
export const BUDGET_RECHECK_MS = 5 * 60_000;

export type RequestAdmission =
  | { admitted: true }
  | { admitted: false; retryAt: number; reason: 'daily_budget' | 'budget_unavailable' };

export type AdmitClassifierRequest = (model: string) => Promise<RequestAdmission>;

type DeferredAdmission = Exclude<RequestAdmission, { admitted: true }>;
/** Share denials across ticks, without crossing database or configured-cap boundaries. */
let deferredByDb = new WeakMap<ClassifierInputDb, Map<string, DeferredAdmission>>();

export function createClassifierAdmission(
  dbi: ClassifierInputDb,
  primaryModel: string,
  fallbackModel?: string | null,
): AdmitClassifierRequest {
  return async (model) => {
    const now = Date.now();
    const roleCap = model === primaryModel
      ? PRIMARY_REQUESTS_PER_DAY
      : model === fallbackModel ? FALLBACK_REQUESTS_PER_DAY : 0;
    // A paid Claude model keeps the primary allowance in either role, so an
    // env override that moves it to the fallback slot cannot triple its
    // daily ceiling. (Two different Claude models, one per role, still get
    // 500 each.)
    const cap = isClaudeModel(model) ? Math.min(roleCap, PRIMARY_REQUESTS_PER_DAY) : roleCap;
    const dailyDenied = {
      admitted: false as const,
      retryAt: Math.min(now + BUDGET_RECHECK_MS, Date.parse(nextGoogleQuotaResetIso(now))),
      reason: 'daily_budget' as const,
    };
    if (!cap) return dailyDenied;
    let deferred = deferredByDb.get(dbi);
    if (!deferred) {
      deferred = new Map();
      deferredByDb.set(dbi, deferred);
    }
    const cacheKey = `${model}:${cap}`;
    const cached = deferred.get(cacheKey);
    if (cached && cached.retryAt > now) return cached;
    deferred.delete(cacheKey);
    try {
      // One fixed row/model. Reserve BEFORE HTTP, including retries/failures.
      // Row locking in ON CONFLICT serializes independent workers/CLIs; the
      // conditional UPDATE never admits request cap+1. No network in a DB tx.
      const rows = isNativeClassifierStore(dbi) ? await dbi.reserveRequest(model, cap) : await dbi.execute(sql`
        INSERT INTO llm_request_budget (model, usage_date, requests_reserved, updated_at)
        VALUES (${model}, (now() AT TIME ZONE 'America/Los_Angeles')::date, 1, now())
        ON CONFLICT (model) DO UPDATE
        SET usage_date = EXCLUDED.usage_date,
            requests_reserved = CASE
              WHEN llm_request_budget.usage_date < EXCLUDED.usage_date THEN 1
              ELSE llm_request_budget.requests_reserved + 1
            END,
            updated_at = now()
        WHERE llm_request_budget.usage_date < EXCLUDED.usage_date
           OR (llm_request_budget.usage_date = EXCLUDED.usage_date
               AND llm_request_budget.requests_reserved < ${cap})
        RETURNING requests_reserved AS reserved
      `) as Array<{ reserved: number }>;
      if (!rows.length || rows[0]!.reserved >= cap) deferred.set(cacheKey, dailyDenied);
      if (!rows.length) {
        log.warn('classify: local request budget denied; deferring API calls', {
          model,
          reason: dailyDenied.reason,
          recheckAt: new Date(dailyDenied.retryAt).toISOString(),
        });
      }
      return rows.length ? { admitted: true } : dailyDenied;
    } catch (err) {
      // Missing migration/DB outage must not turn the guard into extra usage.
      // A one-minute retry cache bounds outage probes to 2/minute/process.
      const unavailable = {
        admitted: false as const,
        retryAt: now + 60_000,
        reason: 'budget_unavailable' as const,
      };
      deferred.set(cacheKey, unavailable);
      log.warn('classify: request budget unavailable; deferring API calls', {
        model,
        error: err instanceof Error ? err.message : String(err),
      });
      return unavailable;
    }
  };
}

/** Isolate tests; production resets naturally at the cached retry time. */
export function resetClassifierAdmission(): void {
  deferredByDb = new WeakMap();
}
