import { COLLAB_CACHE_MS } from './refresh';
import { withQueryDeadline } from '@tsukimi/db';

export const COLLAB_FILL_MAX_BYTES = 96 * 1024;
export const COLLAB_FILL_MIN_BYTES = 8 * 1024;
export const COLLAB_BURST_BYTES = 1024 * 1024;
const BYTES_PER_MS = COLLAB_FILL_MAX_BYTES / COLLAB_CACHE_MS;

export class CollabRefreshThrottled extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super('collaborator refresh budget temporarily exhausted');
  }
}

/** Per-process coalescing and replenishing row-byte budget; no ISR writes.
 * Reserve a worst-case fill before SQL, refund unused bytes on success.
 * Failures/unreported reads keep the reservation. The 8 KiB floor also bounds
 * statement frequency. Neither this nor CDN caching is a global quota limit. */
export function createCollabRefreshCache<T>(
  load: (id: string, onReadBytes: (bytes: number) => void) => Promise<T>,
  now = Date.now,
) {
  const entries = new Map<
    string,
    { promise: Promise<T>; expires: number; pending: boolean }
  >();
  let available = COLLAB_BURST_BYTES;
  let refilledAt = now();
  const replenish = () => {
    const time = now();
    available = Math.min(COLLAB_BURST_BYTES,
      available + Math.max(0, time - refilledAt) * BYTES_PER_MS);
    refilledAt = Math.max(refilledAt, time);
  };
  return (id: string, revision = ''): Promise<T> => {
    const key = `${id}:${revision}`;
    const existing = entries.get(key);
    if (existing && (existing.pending || existing.expires > now()))
      return existing.promise;
    for (const [key, entry] of entries)
      if (!entry.pending && entry.expires <= now()) entries.delete(key);
    if (entries.size >= 64)
      return Promise.reject(new Error('collaborator refresh cache full'));
    replenish();
    if (available < COLLAB_FILL_MAX_BYTES) {
      return Promise.reject(new CollabRefreshThrottled(Math.ceil(
        (COLLAB_FILL_MAX_BYTES - available) / BYTES_PER_MS / 1000,
      )));
    }
    available -= COLLAB_FILL_MAX_BYTES;
    let readBytes = 0;
    let reported = false;
    const recordRead = (bytes: number) => {
      if (!Number.isSafeInteger(bytes) || bytes < 0)
        throw new Error('invalid collaborator read measurement');
      reported = true;
      readBytes += bytes;
      if (readBytes > COLLAB_FILL_MAX_BYTES)
        throw new Error('collaborator SQL payload budget');
    };
    const entry = {
      promise: withQueryDeadline(6_000, () => load(id, recordRead), { detached: true }),
      expires: Infinity,
      pending: true,
    };
    entries.set(key, entry);
    void entry.promise.then(
      () => {
        replenish();
        if (reported) available = Math.min(COLLAB_BURST_BYTES,
          available + COLLAB_FILL_MAX_BYTES - Math.max(COLLAB_FILL_MIN_BYTES, readBytes));
        entry.pending = false;
        entry.expires = now() + COLLAB_CACHE_MS;
      },
      () => {
        // Cache failures too; outage traffic cannot amplify SQL.
        entry.pending = false;
        entry.expires = now() + COLLAB_CACHE_MS;
      },
    );
    return entry.promise;
  };
}
