import { defineCloudflareConfig } from '@opennextjs/cloudflare';
import kvIncrementalCache from '@opennextjs/cloudflare/overrides/incremental-cache/kv-incremental-cache';
import { withRegionalCache } from '@opennextjs/cloudflare/overrides/incremental-cache/regional-cache';
import doQueue from '@opennextjs/cloudflare/overrides/queue/do-queue';
import d1NextTagCache from '@opennextjs/cloudflare/overrides/tag-cache/d1-next-tag-cache';

/**
 * Cloudflare Workers build (OpenNext). See docs/runbook-cloudflare-workers.md.
 *
 * - Incremental cache (ISR pages + `unstable_cache` data): KV, fronted by the
 *   per-colo Cache API. In OpenNext 1.20.6–1.20.12 (regional-cache.js is
 *   unchanged between them) / Next 16, even regional hits read
 *   KV for lazy tag validation; do not count them as zero-billed-KV reads.
 *   The pinned adapter patch requires NEXT_REGIONAL_CACHE_NAMESPACE so the
 *   same build can run in staging and production without regional collisions.
 * - Tag cache (`revalidateTag` / `revalidatePath`): D1. Every cache hit still
 *   checks it, so the Render worker's revalidate calls take effect everywhere.
 * - Time-based revalidation queue: a Durable Object that de-duplicates
 *   background regenerations of the same path.
 */
export default defineCloudflareConfig({
  incrementalCache: withRegionalCache(kvIncrementalCache, { mode: 'long-lived' }),
  tagCache: d1NextTagCache,
  queue: doQueue,
});
