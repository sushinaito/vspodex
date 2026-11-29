/** A local admission refusal, before storage work. The delay is a minimum
 * refill estimate; other requests may spend the available tokens meanwhile. */
export class ExternalLiveThrottled extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super('External live read budget unavailable');
    this.name = 'ExternalLiveThrottled';
  }
}

/** Completed and failed reads share a 30s cache. A per-process token bucket
 * bounds cold/many-identity traffic: 16 fills in a burst, then one per 30s
 * across all identities. This is not a global fleet or billing limit. */
export function createExternalLiveCache<T>(
  load: (key: string) => Promise<T>,
  now = Date.now,
  cacheCompleted: (key: string) => boolean = () => true,
  queryCost: (key: string) => number = () => 1,
  reserve: (key: string) => number = () => 0,
  exempt: (key: string) => boolean = () => false,
) {
  const entries = new Map<
    string,
    { promise: Promise<T>; expires: number; pending: boolean }
  >();
  let tokens = 16,
    last = now();
  return (key: string): Promise<T> => {
    const old = entries.get(key);
    if (old && (old.pending || old.expires > now())) return old.promise;
    for (const [id, entry] of entries)
      if (!entry.pending && entry.expires <= now()) entries.delete(id);
    const time = now();
    tokens = Math.min(16, tokens + Math.max(0, time - last) / 30_000);
    last = Math.max(time, last);
    // An exempt key (a fixed, known set: see createExternalLiveDispatcher)
    // spends nothing and is never refused; it is still coalesced and cached.
    if (!exempt(key)) {
      const cost = queryCost(key);
      const remaining = reserve(key);
      if (!Number.isInteger(cost) || cost < 1 || !Number.isInteger(remaining) || remaining < 0 || cost + remaining > 16)
        return Promise.reject(new Error('Invalid query cost'));
      // Exempt entries do not count toward the ceiling, so cached POV reads
      // never crowd out admissions or other reads.
      let held = 0;
      for (const id of entries.keys()) if (!exempt(id)) held++;
      if (tokens < cost + remaining || held >= 64)
        return Promise.reject(new ExternalLiveThrottled(Math.max(
          1,
          Math.ceil((cost + remaining - tokens) * 30),
          held >= 64 ? 30 : 0,
        )));
      tokens -= cost;
    }
    const entry = {
      promise: Promise.resolve().then(() => load(key)),
      expires: Infinity,
      pending: true,
    };
    entries.set(key, entry);
    const settle = () => {
      entry.pending = false;
      if (cacheCompleted(key)) entry.expires = now() + 30_000;
      else entries.delete(key);
    };
    void entry.promise.then(settle, settle);
    return entry.promise;
  };
}

/** Keep three tokens available for the dearest admission: an ordinary one
 * (`interest:`) runs two SQL statements, one carrying the validated CR Cup
 * hint (`cup-start:`, its own mode so a native storage suffix never changes
 * the price) up to three. Reads cannot spend this reserve, even before a due
 * admission reaches the process. No queue, extra refill or detached work is
 * needed; the bucket and its refill are unchanged. */
/** `exemptRead` names snapshot reads that skip the bucket (production: the
 * CR Cup POV identities, pov-read-exempt.ts). On 2026-10-03 the scrim's POV
 * pages drained one refill per 30 s per process and most of their reads got
 * 429. An exempt read still shares the 30 s cache, so it costs at most one
 * query per identity per 30 s per process, for a fixed set of identities.
 * Admissions are never exempt. */
export function createExternalLiveDispatcher<T>(load: (key: string) => Promise<T>, now = Date.now, exemptRead: (key: string) => boolean = () => false) {
  return createExternalLiveCache(load, now,
    key => key.startsWith('read:'),
    key => key.startsWith('cup-start:') ? 3 : key.startsWith('interest:') ? 2 : 1,
    key => key.startsWith('read:') ? 3 : 0,
    key => key.startsWith('read:') && exemptRead(key),
  );
}
