'use client';

import {
  emptyFlags,
  eventFlags,
  mergeFlags,
  usageDay,
  validFlags,
  type UsageFeature,
  type UsageFlags,
  type UsagePhase,
} from './events';

export const USAGE_STORAGE_KEY = 'ts:product-usage:v1';
export const USAGE_BUDGET_KEY = 'ts:product-usage:budget';
export const USAGE_OPTOUT_KEY = 'ts:product-usage:off';
export const USAGE_CONSENT_KEY = 'ts:product-usage:consent';
export const USAGE_PREFERENCE_EVENT = 'ts:product-usage:preference';
export const MAX_USAGE_BATCHES = 8;
const MIN_GAP = 120_000;
const listeners = new Set<() => void>();
interface Budget {
  day: string;
  batches: number;
  lastSent: number;
  closed: boolean;
}
interface Stored extends Budget {
  visitReserved: boolean;
  visitor: string;
  owner: string | null;
  epoch: string;
  flags: UsageFlags;
  sent: UsageFlags;
}
export interface UsageContext {
  readonly day: string;
  readonly visitor: string;
  readonly owner: string | null;
  readonly epoch: string;
}
interface Collector {
  context: UsageContext | null;
  allowed: () => boolean;
  accept: (flags: UsageFlags, context: UsageContext) => void;
}
let active: Collector | null = null;
let preferenceRevision = 0;
let preferenceBlocked = false;
let preferenceError: boolean | null = null;
const notify = () => {
  for (const listener of listeners) listener();
};
export function subscribeUsageContext(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function getUsageContext(): UsageContext | null {
  return active?.context?.day === usageDay() && active.allowed() ? active.context : null;
}
function emit(flags: UsageFlags, context: UsageContext | null) {
  if (context && context === getUsageContext()) active?.accept(flags, context);
}
/** No unowned startup buffer: only measurements made in a known context count. */
export function trackUsage(feature: UsageFeature, phase: UsagePhase = 'succeeded') {
  emit(eventFlags(feature, phase), getUsageContext());
}
/** Capture before an async business action; stale completions cannot change owner/day. */
export function captureUsage(context: UsageContext | null = getUsageContext()) {
  return (feature: UsageFeature, phase: UsagePhase = 'succeeded') =>
    emit(eventFlags(feature, phase), context);
}
export function trackEngaged() {
  emit({ ...emptyFlags(), engaged: true }, getUsageContext());
}
export function usageOptedOut(): boolean {
  if (preferenceBlocked) return true;
  try {
    const preference = localStorage.getItem(USAGE_OPTOUT_KEY);
    const consent = localStorage.getItem(USAGE_CONSENT_KEY);
    return (
      navigator.doNotTrack === '1' ||
      (navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl ===
        true ||
      consent === 'deny' ||
      (preference !== null && (!preference.startsWith('allow:') || consent !== preference))
    );
  } catch {
    return true;
  }
}
function consentRequestMatches(expected: string | null): boolean {
  try {
    return localStorage.getItem(USAGE_OPTOUT_KEY) === expected;
  } catch {
    return false;
  }
}
/** The choice that could not be saved, or null. Collection stays off in this tab. */
export function getUsagePreferenceError(): boolean | null {
  return preferenceError;
}
/** Consent cleanup shares the collector lock, but must run while collection is off. */
export async function setUsageOptedOut(off: boolean): Promise<void> {
  // An opt-in is still disabled until its cleanup commits. A later choice replaces
  // this marker, preventing a queued opt-in from undoing a newer opt-out.
  const changed = () => window.dispatchEvent(new Event(USAGE_PREFERENCE_EVENT));
  const revision = ++preferenceRevision;
  preferenceBlocked = true;
  preferenceError = null;
  changed();
  let committed = false;
  try {
    const previous = localStorage.getItem(USAGE_OPTOUT_KEY);
    const intent = off ? '1' : `allow:${crypto.randomUUID()}`;
    let written = false;
    try {
      localStorage.setItem(USAGE_OPTOUT_KEY, intent);
      written = true;
    } catch (error) {
      // A full store can still support reads/removals. Persist a deny after locked
      // cleanup frees our identity/flags; never remove the budget or other data.
      if (!off) throw error;
    }
    // Shared cleanup belongs only to the locked commit below: a newer allowance
    // may already have committed while this request's storage write was returning.
    changed();
    const commit = () => {
      const expected = written ? intent : previous;
      const superseded = () =>
        revision !== preferenceRevision || localStorage.getItem(USAGE_OPTOUT_KEY) !== expected;
      if (superseded()) return true;
      localStorage.removeItem(USAGE_STORAGE_KEY);
      if (off) {
        if (written) localStorage.removeItem(USAGE_CONSENT_KEY);
        // Do not retry a write to the request marker: it could overwrite a newer
        // allow request arriving after our check. A deny acknowledgement also
        // covers the default (absent request); a newer allow commits after this
        // lock holder and replaces it. Thus cleanup never writes a stale request.
        else localStorage.setItem(USAGE_CONSENT_KEY, 'deny');
      } else {
        // Never erase/overwrite the request marker here: another tab may revoke
        // while this lock holder runs. Only an acknowledgement of the latest
        // allow request enables collection. This token is never sent to the server.
        localStorage.setItem(USAGE_CONSENT_KEY, intent);
        if (localStorage.getItem(USAGE_OPTOUT_KEY) !== intent)
          localStorage.removeItem(USAGE_CONSENT_KEY);
      }
      return true;
    };
    if (navigator.locks?.request) {
      committed = await navigator.locks.request(
        USAGE_STORAGE_KEY,
        { signal: AbortSignal.timeout(2000) },
        commit,
      );
    } else committed = commit(); // No collector can run without Web Locks.
  } catch {
    // Fail closed locally even when no durable preference could be written.
  } finally {
    if (revision === preferenceRevision) {
      preferenceBlocked = !committed;
      preferenceError = committed ? null : off;
    }
    changed();
  }
}
export function usageRouteExcluded(pathname: string): boolean {
  return /\/(admin|login)(\/|$)/.test(pathname);
}
const sameIdentity = (a: UsageContext, b: UsageContext | null) =>
  !!b &&
  a.day === b.day &&
  a.visitor === b.visitor &&
  a.owner === b.owner &&
  a.epoch === b.epoch;
const different = (a: UsageFlags, b: UsageFlags) => JSON.stringify(a) !== JSON.stringify(b);
function validBudget(value: Budget | null): value is Budget {
  return (
    !!value &&
    value.day === usageDay() &&
    Number.isInteger(value.batches) &&
    value.batches >= 0 &&
    Number.isFinite(value.lastSent) &&
    typeof value.closed === 'boolean'
  );
}

/** All shared identity/state/budget changes use the same origin-wide Web Lock.
 * Without locks or storage, collection stays off rather than breaking the cap. */
export function startUsageCollection(account: string | null, disabled = false): () => void {
  const browserMode = process.env.NEXT_PUBLIC_USAGE_IDENTITY_MODE === 'browser';
  let visibleDay = document.visibilityState === 'visible' ? usageDay() : null;
  let state: Stored | null = null;
  let stopped = false;
  let failed = false;
  let revision = 0;
  let inFlight = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let midnight: ReturnType<typeof setTimeout> | undefined;
  const collector: Collector = {
    context: null,
    allowed: () =>
      !stopped &&
      !failed &&
      !disabled &&
      (!browserMode || visibleDay === usageDay()) &&
      !!navigator.locks?.request &&
      !usageOptedOut() &&
      !usageRouteExcluded(location.pathname),
    accept,
  };
  const current = () => active === collector && collector.allowed();
  const publish = (next: Stored | null) => {
    state = next;
    if (!next || !sameIdentity(next, collector.context)) {
      collector.context = next
        ? {
            day: next.day,
            visitor: next.visitor,
            owner: next.owner,
            epoch: next.epoch,
          }
        : null;
      if (active === collector) notify();
    }
  };
  const invalidate = () => {
    revision++;
    clearTimeout(timer);
    timer = undefined;
    publish(null);
  };
  const locked = async <T>(job: () => T): Promise<T | undefined> => {
    if (!current()) return;
    const ownRevision = revision;
    try {
      return await navigator.locks.request(
        USAGE_STORAGE_KEY,
        { signal: AbortSignal.timeout(2000) },
        () => {
          if (current() && revision === ownRevision) return job();
        },
      );
    } catch {
      failed = true;
      invalidate();
    }
  };
  // Called only while holding the lock. The separate budget has no identifier and
  // survives opting out (which removes the identity/flags), so opt-in cannot refill it.
  const read = (): Stored => {
    const raw = JSON.parse(localStorage.getItem(USAGE_STORAGE_KEY) ?? 'null') as Stored | null;
    const savedBudget = JSON.parse(
      localStorage.getItem(USAGE_BUDGET_KEY) ?? 'null',
    ) as Budget | null;
    const budget: Budget = {
      day: usageDay(),
      batches: 0,
      lastSent: 0,
      closed: false,
    };
    for (const candidate of [raw, savedBudget])
      if (validBudget(candidate)) {
        budget.batches = Math.max(budget.batches, candidate.batches);
        budget.lastSent = Math.max(budget.lastSent, candidate.lastSent);
        budget.closed ||= candidate.closed;
      }
    const valid =
      validBudget(raw) &&
      typeof raw.visitor === 'string' &&
      typeof raw.epoch === 'string' &&
      validFlags(raw.flags) &&
      validFlags(raw.sent);
    if (valid) return {
      ...raw, ...budget,
      // Older clients already counted this ID when a feature batch succeeded.
      visitReserved: raw.visitReserved === true || different(raw.sent, emptyFlags()),
    };
    return {
      ...budget,
      visitReserved: false,
      visitor: crypto.randomUUID(),
      epoch: crypto.randomUUID(),
      owner: account,
      flags: emptyFlags(),
      sent: emptyFlags(),
    };
  };
  const save = (next: Stored) => {
    const { day, batches, lastSent, closed } = next;
    // Persist the reservation first: a failed identity write cannot refill the budget.
    localStorage.setItem(USAGE_BUDGET_KEY, JSON.stringify({ day, batches, lastSent, closed }));
    localStorage.setItem(USAGE_STORAGE_KEY, JSON.stringify(next));
    // Another tab can revoke consent after this writer's admission check. The
    // locked cleanup follows us; also purge here if that tab closes while waiting.
    if (usageOptedOut()) {
      localStorage.removeItem(USAGE_STORAGE_KEY);
      invalidate();
      return false;
    }
    publish(next);
    armMidnight();
    return true;
  };
  const pending = (next: Stored) =>
    (browserMode && !next.visitReserved) || different(next.flags, next.sent);
  const schedule = () => {
    if (timer || !current() || !state || state.closed || !pending(state))
      return;
    timer = setTimeout(
      () => {
        timer = undefined;
        void flush(false);
      },
      Math.max(browserMode && !state.visitReserved ? 1000 : 15_000, state.lastSent + MIN_GAP - Date.now()),
    );
  };
  const armMidnight = () => {
    if (midnight) return;
    midnight = setTimeout(
      () => {
        midnight = undefined;
        initialize();
      },
      Date.parse(usageDay() + 'T00:00:00+09:00') + 86_400_001 - Date.now(),
    );
  };
  const initialize = () => {
    if (document.visibilityState === 'visible') visibleDay = usageDay();
    invalidate();
    clearTimeout(midnight);
    midnight = undefined;
    if (!current()) return;
    armMidnight();
    void locked(() => {
      const next = read();
      save(
        next.owner === account
          ? next
          : {
              ...next,
              owner: account,
              epoch: crypto.randomUUID(),
              flags: emptyFlags(),
              sent: emptyFlags(),
            },
      );
      schedule();
    });
  };
  function accept(flags: UsageFlags, context: UsageContext) {
    if (!state || state.closed || !different(mergeFlags(state.flags, flags), state.flags))
      return;
    void locked(() => {
      const next = read();
      if (next.owner !== account) {
        invalidate();
        return;
      }
      if (!sameIdentity(next, context)) {
        save(next);
        return;
      }
      if (next.closed) {
        publish(next);
        return;
      }
      const combined = mergeFlags(next.flags, flags);
      if (different(combined, next.flags)) save({ ...next, flags: combined });
      else publish(next);
      schedule();
    });
  }
  async function flush(teardown: boolean) {
    if (inFlight) return;
    inFlight = true;
    const reservation = await locked(() => {
      // Capture before reading/writing state. Storage events can arrive after a
      // peer's complete opt-out/opt-in cycle, leaving our cached context stale.
      const consentRequest = localStorage.getItem(USAGE_OPTOUT_KEY);
      const next = read();
      if (next.owner !== account) {
        invalidate();
        return;
      }
      if (!sameIdentity(next, collector.context)) {
        save(next);
        return;
      }
      if (next.closed || !pending(next)) {
        publish(next);
        return;
      }
      if (!teardown && Date.now() - next.lastSent < MIN_GAP) {
        publish(next);
        schedule();
        return;
      }
      const limited = next.batches >= MAX_USAGE_BATCHES;
      const flags = { ...next.flags };
      if (
        !save({
          ...next,
          // Reserve under the shared lock before fetch, including an empty visit.
          // Peers/reloads cannot resend it while the response is still pending.
          visitReserved: browserMode || next.visitReserved,
          batches: next.batches + 1,
          lastSent: Date.now(),
          closed: limited,
        })
      )
        return;
      return {
        context: collector.context,
        consentRequest,
        body: {
          day: next.day, visitor: next.visitor,
          account: process.env.NEXT_PUBLIC_USAGE_IDENTITY_MODE === 'browser' ? null : account,
          flags, limited,
        },
      };
    });
    if (
      !reservation?.context ||
      reservation.context !== getUsageContext() ||
      !consentRequestMatches(reservation.consentRequest)
    ) {
      inFlight = false;
      return;
    }
    // No network work under the lock; another tab can reserve while this is pending.
    let ok = false;
    try {
      const response = await fetch('/api/product-usage', {
        method: 'POST',
        credentials: process.env.NEXT_PUBLIC_USAGE_IDENTITY_MODE === 'browser' ? 'omit' : 'same-origin',
        // Same-origin defaults otherwise disclose the page path/query in Referer.
        // Preserve Origin for collector admission without sending content IDs.
        referrerPolicy: 'strict-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(reservation.body),
        keepalive: teardown,
      });
      ok = response.ok;
    } catch {
      /* A failed batch closes the sender; no retry loop. */
    }
    if (!ok) {
      // Delivery failure belongs to the shared day budget, even after an account
      // change stops this collector or privacy cleanup removes its identity.
      // Never write identifiers here or close a newer day's allowance.
      try {
        await navigator.locks.request(
          USAGE_STORAGE_KEY,
          { signal: AbortSignal.timeout(2000) },
          () => {
            const budget = JSON.parse(localStorage.getItem(USAGE_BUDGET_KEY) ?? 'null') as Budget | null;
            if (reservation.body.day !== usageDay() || !validBudget(budget)) return;
            const { day, batches, lastSent } = budget;
            localStorage.setItem(USAGE_BUDGET_KEY, JSON.stringify({ day, batches, lastSent, closed: true }));
          },
        );
      } catch {
        failed = true;
        invalidate();
      }
    }
    await locked(() => {
      if (reservation.context !== getUsageContext()) return;
      const next = read();
      if (next.owner !== account) {
        invalidate();
        return;
      }
      if (!sameIdentity(next, reservation.context)) {
        save(next);
        return;
      }
      save({
        ...next,
        sent: ok ? mergeFlags(next.sent, reservation.body.flags) : next.sent,
        closed: next.closed || !ok,
      });
    });
    inFlight = false;
    schedule();
  }
  const synchronize = () =>
    void locked(() => {
      const next = read();
      // Do not fight a newer tab's account while this tab is awaiting auth sync.
      if (next.owner !== account) {
        invalidate();
        return;
      }
      save(next);
      schedule();
    });
  const preference = () => {
    if (!current() || state?.day !== usageDay()) initialize();
    else synchronize(); // Preserve valid action tokens on duplicate notifications.
  };
  const storage = (event: StorageEvent) => {
    if (event.key === USAGE_OPTOUT_KEY || event.key === USAGE_CONSENT_KEY || event.key === null)
      preference();
    else if (event.key === USAGE_STORAGE_KEY && current()) synchronize();
  };
  const visibility = () => {
    if (document.visibilityState === 'visible') visibleDay = usageDay();
    notify();
    if (state?.day !== usageDay()) initialize();
    if (document.visibilityState === 'hidden') void flush(true);
  };
  const pagehide = () => {
    void flush(true);
  };
  active = collector;
  initialize();
  window.addEventListener('pagehide', pagehide);
  document.addEventListener('visibilitychange', visibility);
  window.addEventListener(USAGE_PREFERENCE_EVENT, preference);
  window.addEventListener('storage', storage);
  return () => {
    stopped = true;
    invalidate();
    clearTimeout(midnight);
    if (active === collector) {
      active = null;
      notify();
    }
    window.removeEventListener('pagehide', pagehide);
    document.removeEventListener('visibilitychange', visibility);
    window.removeEventListener(USAGE_PREFERENCE_EVENT, preference);
    window.removeEventListener('storage', storage);
  };
}
