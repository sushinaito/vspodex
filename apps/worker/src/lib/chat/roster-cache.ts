/**
 * In-memory youtube_channel_id → channel.id lookup for the chat ingest filter.
 * The hot path is "for every chat message, is this author a roster member?",
 * so we cache the entire map in memory and refresh periodically.
 *
 * The map is small (a few hundred entries at most — one per roster channel
 * with a YouTube platform link) so we don't bother with LRU.
 */
import { sql } from '@tsukimi/db';
import { db } from '../db';
import { log } from '../log';
import { assertChatStore, type ChatStore } from './store';

const DEFAULT_REFRESH_MS = 5 * 60_000;

export class RosterCache {
  private map = new Map<string, string>();
  private lastAttemptAt = 0;
  private refreshing: Promise<void> | null = null;

  constructor(
    private readonly refreshIntervalMs: number = DEFAULT_REFRESH_MS,
    private readonly store?: ChatStore,
  ) { assertChatStore(store); }

  /**
   * Look up our channel.id for a YouTube author. Returns null when the
   * author isn't in our roster. Triggers a refresh if the cache is stale,
   * but returns the current snapshot synchronously regardless — staleness
   * here just means "we might miss a roster member that was added in the
   * last 5min", which the next refresh catches.
   */
  lookup(youtubeChannelId: string): string | null {
    if (!this.refreshing && Date.now() - this.lastAttemptAt > this.refreshIntervalMs) {
      void this.refresh().catch((err) => log.error('chat.roster: refresh failed', err));
    }
    return this.map.get(youtubeChannelId) ?? null;
  }

  refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      const rows = this.store ? await this.store.roster() : await db().execute<{ channel_id: string; platform_channel_id: string }>(sql`
        SELECT cpl.channel_id, cpl.platform_channel_id
        FROM channel_platform_link cpl
        JOIN channel c ON c.id = cpl.channel_id
        WHERE cpl.platform = 'youtube'
          AND c.is_active = true
          AND c.review_status = 'approved'
      `);
      const next = new Map<string, string>();
      for (const row of rows) next.set(row.platform_channel_id, row.channel_id);
      this.map = next;
      log.info('chat.roster: refreshed', { count: this.map.size });
    })().finally(() => {
      // Failed refreshes need the same cooldown as healthy ones. Otherwise
      // every new chat message can trigger another DB query during an outage.
      // Keep the last good map; only the completed attempt advances the clock.
      this.lastAttemptAt = Date.now();
      this.refreshing = null;
    });
    return this.refreshing;
  }

  /** Prevent mixed database dependencies when native ingestion is selected. */
  usesStore(store: ChatStore): boolean {
    return this.store === store;
  }

  size(): number {
    return this.map.size;
  }

}
