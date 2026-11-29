import { withNativeStorageWork, withQueryDeadline, waitUntil } from '@tsukimi/db';
import { currentNativeWebContext } from '@/lib/db/native-web-context';
import type { MusicTrackRow } from './queries';

// Public rows only. One bounded entry per process, no durable cache writes.
// Moderation/catalog changes become visible within five minutes; failed reads
// are never cached and concurrent misses share the same database request.
export function createPickerCatalogCache(load: () => Promise<MusicTrackRow[]>) {
  type Entry = { cached?: { rows: MusicTrackRow[]; expiresAt: number }; pending?: Promise<MusicTrackRow[]> };
  const source: Entry = {};
  // Retain the existing single PG entry. Native identities share a fixed local
  // ceiling; never evict in-flight work and start a duplicate for that identity.
  const nativeEntries = new Map<string, Entry>();
  return async () => {
    const native = currentNativeWebContext();
    let entry = source;
    if (native) {
      const key = native.options.namespace;
      if (!nativeEntries.has(key)) {
        if (nativeEntries.size >= 4) {
          const victim = [...nativeEntries].find(([, value]) => !value.pending);
          if (!victim) throw new Error('Native picker namespace capacity exceeded');
          nativeEntries.delete(victim[0]);
        }
        nativeEntries.set(key, {});
      }
      entry = nativeEntries.get(key)!;
    }
    if (entry.cached && Date.now() < entry.cached.expiresAt) return entry.cached.rows;
    if (!entry.pending) {
      const fill = native ? withNativeStorageWork(() => withQueryDeadline(10_000, load, { detached: true })) : load();
      entry.pending = fill.then((rows) => {
        entry.cached = { rows, expiresAt: Date.now() + 300_000 };
        return rows;
      }).finally(() => { entry.pending = undefined; });
      if (native) waitUntil(entry.pending.then(() => {}, () => {}));
    }
    return entry.pending;
  };
}

export function personalizePicker(
  catalog: MusicTrackRow[],
  favorites: { channelId: string; displayOrder: number | null }[],
): MusicTrackRow[] {
  const orders = new Map(favorites.map((f) => [f.channelId, f.displayOrder]));
  // Stable sorting preserves PostgreSQL's channel/title collation within
  // equal favorite ranks, including nulls-last. Never mutate shared rows.
  return catalog.map((row) => ({
    ...row,
    channel: { ...row.channel },
    isFavoriteChannel: orders.has(row.channel.id),
  })).sort((a, b) => {
    const aOrder = orders.get(a.channel.id) ?? Infinity;
    const bOrder = orders.get(b.channel.id) ?? Infinity;
    return aOrder === bOrder ? 0 : aOrder - bOrder;
  });
}
