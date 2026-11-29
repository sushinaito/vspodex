import { performance } from 'node:perf_hooks';
import { currentNativeWebContext } from '@/lib/db/native-web-context';
import { webQuotaSavingsEnabled } from '@/lib/quota-savings';

type Family = 'highlights' | 'monitor' | 'live-slots' | 'channels-index'
  | 'collaborators' | 'live-collaborators' | 'external-collaborators' | 'event-participation';
type KeyPart = string | number | null;
type Entry = { value: unknown; startedAt: number; sequence: number; bytes: number; family: Family };
const TTL_MS = 15_000;
const MAX_ENTRIES = 64;
const MAX_VALUE_BYTES = 128 * 1024;
const MAX_BYTES = 2 * 1024 * 1024;
const COLLAB_FAMILIES: readonly Family[] = ['collaborators', 'live-collaborators',
  'external-collaborators', 'event-participation'];
const families: Family[] = ['highlights', 'monitor', 'live-slots', 'channels-index',
  ...COLLAB_FAMILIES];

/** Completed public DTOs only. Never retain or join a request's pending promise. */
export function createPublicReadCache(now: () => number = () => performance.now()) {
  const entries = new Map<string, Entry>();
  const generations = new Map<Family, number>();
  let bytes = 0;
  let sequence = 0;
  const counters = { hits: 0, misses: 0, stores: 0, skipped: 0, errors: 0 };
  function remove(key: string) {
    const entry = entries.get(key);
    if (entry) bytes -= entry.bytes;
    entries.delete(key);
  }
  function fresh(startedAt: number, at: number) {
    return at >= startedAt && at - startedAt < TTL_MS;
  }
  function invalidate(selected: readonly Family[] = families) {
    for (const family of selected) generations.set(family, (generations.get(family) ?? 0) + 1);
    for (const [key, entry] of entries) if (selected.includes(entry.family)) remove(key);
  }
  async function read<T>(family: Family, parts: readonly KeyPart[],
    loader: (markPartial: () => void) => Promise<T>, namespace?: string): Promise<T> {
    // This fixed tuple excludes objects, Dates, undefined and non-finite numbers.
    // JSON preserves string/number/null identity without delimiter collisions.
    if (parts.length > 4 || parts.some((part) => part !== null
      && (typeof part === 'string' ? part.length > 128
        : typeof part !== 'number' || !Number.isFinite(part)))) return loader(() => {});
    const key = JSON.stringify(namespace === undefined ? [family, ...parts] : ['native-web-d1', namespace, family, ...parts]);
    const startedAt = now();
    const entry = entries.get(key);
    if (entry && fresh(entry.startedAt, startedAt)) {
      counters.hits++;
      return structuredClone(entry.value) as T;
    }
    if (entry) remove(key);
    counters.misses++;
    const readSequence = ++sequence;
    const generation = generations.get(family) ?? 0;
    let partial = false;
    let value: T;
    try { value = await loader(() => { partial = true; }); }
    catch (error) { counters.errors++; throw error; }
    if (partial || value == null || generation !== (generations.get(family) ?? 0)
      || !fresh(startedAt, now())) { counters.skipped++; return value; }
    // Concurrent misses remain independent. An older completion must never
    // replace a result whose read started later.
    if ((entries.get(key)?.sequence ?? -Infinity) > readSequence) return value;
    try {
      const json = JSON.stringify(value);
      const size = json === undefined ? Infinity : Buffer.byteLength(json);
      if (size > MAX_VALUE_BYTES) { counters.skipped++; return value; }
      const copy = structuredClone(value);
      const at = now();
      if (!fresh(startedAt, at)) { counters.skipped++; return value; }
      for (const [oldKey, old] of entries) if (!fresh(old.startedAt, at)) remove(oldKey);
      remove(key);
      while (entries.size >= MAX_ENTRIES || bytes + size > MAX_BYTES) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        remove(oldest);
      }
      entries.set(key, { value: copy, startedAt, sequence: readSequence, bytes: size, family });
      bytes += size;
      counters.stores++;
    } catch {
      // Unsupported DTO serialization only disables reuse; it cannot turn a
      // successful existing read into a failed page or start another query.
      counters.skipped++;
    }
    return value;
  }
  return { read, invalidate, stats: () => ({ ...counters, entries: entries.size, bytes }) };
}

type PublicReadCache = ReturnType<typeof createPublicReadCache>;
const globalCache = globalThis as typeof globalThis & { __tsukimiPublicReadCacheV1?: PublicReadCache };

export function readPublicData<T>(family: Family, parts: readonly KeyPart[],
  loader: (markPartial: () => void) => Promise<T>): Promise<T> {
  const native = currentNativeWebContext();
  const checkedLoad = async (partial: () => void) => {
    const value = await loader(partial);
    currentNativeWebContext();
    return value;
  };
  if (process.env.WEB_PUBLIC_READ_CACHE_ENABLED !== '1' || !webQuotaSavingsEnabled()) {
    return checkedLoad(() => {});
  }
  const cache = globalCache.__tsukimiPublicReadCacheV1 ??= createPublicReadCache();
  return cache.read(family, parts, checkedLoad, native?.options.namespace);
}

/** Best effort within this runtime; other instances expire after at most 15s. */
export function invalidatePublicReads(tag?: string): void {
  const cache = globalCache.__tsukimiPublicReadCacheV1;
  if (!cache) return;
  if (tag === 'collab-lookup') cache.invalidate(COLLAB_FAMILIES);
  else if (tag === undefined || tag === 'streams' || tag === 'list-all-channels') cache.invalidate();
}
