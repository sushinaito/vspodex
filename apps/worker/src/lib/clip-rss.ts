/**
 * Read a YouTube channel's Atom upload feed — the free half of clip ingest.
 *
 * `https://www.youtube.com/feeds/videos.xml?channel_id=UC…` returns the 15
 * newest uploads and, critically, the **full `<media:description>`**. That is
 * everything the 許諾番号 parser needs, so a sweep over every clip channel
 * costs **zero YouTube API units** — the same work through
 * `playlistItems.list` costs 1 unit per channel per sweep.
 *
 * That difference is what makes a 30-minute freshness guarantee affordable:
 *
 *   500 channels × 48 sweeps/day via playlistItems = 24,000 units/day (40% of
 *   the ceiling, and it collides with backfill days).
 *   The same via RSS = 0 units.
 *
 * Two things this feed does NOT give us, both handled by the caller:
 *   - duration, so `is_short` needs a `videos.list` enrichment pass. The feed
 *     does expose Shorts indirectly (the alternate link is a `/shorts/` URL),
 *     which we use as a fallback signal.
 *   - separate metadata/audio language tags used by clip classification.
 * Both are batched 50-per-unit and only run for previously-unseen ids, so a
 * steady-state sweep spends ~1 unit per 50 NEW clips and nothing otherwise.
 *
 * Deliberately hand-parsed rather than pulling in an XML dependency: the
 * document is a fixed, machine-generated Atom shape, we want five fields from
 * it, and the worker's dependency list is deliberately small.
 *
 * ─── On conditional GET ────────────────────────────────────────────────────
 *
 * There isn't one. Measured against the live endpoint, YouTube returns
 * **neither `ETag` nor `Last-Modified`** — only `cache-control: public,
 * max-age=900`. So every fetch downloads the whole body (~52 KB for a
 * 15-entry feed) and an `If-None-Match` handshake is impossible. Two
 * consequences worth stating rather than discovering later:
 *
 *   - Bandwidth, not quota, is the cost: 500 channels × 48 sweeps/day ×
 *     ~52 KB ≈ 1.2 GB/day egress *inbound* to the worker. Free on Render, but
 *     it is not nothing, and it is the reason CLIP_SWEEP_CONCURRENCY exists.
 *   - `max-age=900` means the feed itself is edge-cached for 15 minutes, so
 *     polling faster than that returns staler data than you think. A
 *     30-minute sweep sits comfortably above that floor; going to 5 minutes
 *     would burn bandwidth for no extra freshness. The one caller that DOES
 *     need to beat that TTL is the WebSub push drain, which arrives seconds
 *     after an upload — it passes `bustCache` to reach origin instead.
 *
 * ─── Throttling: YouTube answers a burst with 404, not 429 ─────────────────
 *
 * Measured at 163 channels with 8-way concurrency and no pacing: **114 of
 * them came back 404 or 500**, and the very same feeds returned 200 when
 * fetched individually seconds later. The endpoint sheds load with a
 * *not-found*, which is indistinguishable from a deleted channel unless you
 * retry.
 *
 * Hence two defences here, and they are not optional:
 *   - one retry after a pause before believing any non-OK status, and
 *   - a low default concurrency + per-request spacing in the caller.
 *
 * Empirically, the throttle tracks REQUEST RATE, not concurrency alone:
 *   8-way, no spacing  → ~6 req/s → 114/163 shed
 *   3-way, 250ms       → ~6 req/s →  55/163 shed
 *   2-way, 750ms       → ~2 req/s →  see CLIP_SWEEP_* defaults
 * So the knob that matters is the aggregate rate. Keep it around 2/s; a
 * 163-channel sweep then takes ~80s, which is nothing against a 30-minute
 * cadence.
 *
 * Without this a sweep silently drops most channels and looks like it merely
 * found nothing new.
 */

import { canonicalizeYoutubeThumbUrl } from '@tsukimi/platform';
import { log, sleep } from './log';

interface ClipRssEntry {
  videoId: string;
  title: string;
  description: string | null;
  thumbnailUrl: string | null;
  publishedAt: string | null;
  /** True when the feed's alternate link points at /shorts/ — a free hint. */
  isShortLink: boolean;
}

interface ClipRssResult {
  /** null when the fetch failed. An empty array means "feed read, no entries". */
  entries: ClipRssEntry[] | null;
}

const FEED_BASE = 'https://www.youtube.com/feeds/videos.xml?channel_id=';
const REQUEST_TIMEOUT_MS = 15_000;
/** Pause before the single retry. Long enough to clear a burst window. */
const RETRY_DELAY_MS = 5_000;

/**
 * Rolling suffix for `bustCache`. Paired with the clock so two reads of the
 * same channel inside one millisecond still differ, and wrapped so a daemon
 * that stays up for weeks doesn't grow the number.
 */
let cacheBustSeq = 0;
function cacheBustParam(): string {
  cacheBustSeq = (cacheBustSeq + 1) % 4096;
  return `&_=${Date.now().toString(36)}${cacheBustSeq.toString(36)}`;
}

/** Undo the five XML entities YouTube emits. Order matters: &amp; last. */
function decodeXml(raw: string): string {
  return raw
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function firstMatch(block: string, re: RegExp): string | null {
  const m = re.exec(block);
  return m?.[1] ?? null;
}

/** Exported for tests — pure, no network. */
export function parseClipRss(xml: string): ClipRssEntry[] {
  const entries: ClipRssEntry[] = [];
  // Split on <entry> rather than one giant regex: per-entry parsing keeps a
  // single malformed entry from swallowing its neighbours.
  const chunks = xml.split('<entry>').slice(1);

  for (const chunk of chunks) {
    const body = chunk.split('</entry>')[0] ?? chunk;
    const videoId = firstMatch(body, /<yt:videoId>([^<]+)<\/yt:videoId>/);
    if (!videoId) continue;

    // media:title is the canonical one; the entry-level <title> can carry
    // markup on some feeds.
    const title =
      firstMatch(body, /<media:title>([\s\S]*?)<\/media:title>/) ??
      firstMatch(body, /<title>([\s\S]*?)<\/title>/) ??
      '';

    const description = firstMatch(body, /<media:description>([\s\S]*?)<\/media:description>/);
    const thumbnailRaw = firstMatch(body, /<media:thumbnail\s+url="([^"]+)"/);
    const thumbnailUrl = thumbnailRaw ? canonicalizeYoutubeThumbUrl(decodeXml(thumbnailRaw)) : null;
    const publishedAt = firstMatch(body, /<published>([^<]+)<\/published>/);
    const alternate = firstMatch(body, /<link\s+rel="alternate"\s+href="([^"]+)"/);

    entries.push({
      videoId,
      title: decodeXml(title).trim(),
      description: description === null ? null : decodeXml(description),
      thumbnailUrl,
      publishedAt,
      isShortLink: Boolean(alternate && alternate.includes('/shorts/')),
    });
  }

  return entries;
}

/**
 * Fetch and parse one channel's feed.
 *
 * Network failures and non-OK responses resolve to `entries: null` rather
 * than throwing: one unreachable channel must not abort a sweep over 500.
 * An empty array is different — it means the feed parsed but held nothing.
 */
export async function fetchClipRss(
  platformChannelId: string,
  options: {
    signal?: AbortSignal;
    /** Test override; production uses the bounded default above. */
    requestTimeoutMs?: number;
    /** Test override; production retains the backoff above. */
    retryDelayMs?: number;
    /**
     * Append a unique query parameter so the read misses YouTube's edge cache
     * and reaches origin.
     *
     * Only the WebSub push path should set this. A push lands ~7 seconds after
     * the upload, well inside the feed's `max-age=900` (see the header), so an
     * ordinary read there returns a copy that predates the very video we were
     * just notified about — the notification is then wasted and the clip waits
     * for the next 30-minute sweep instead.
     *
     * Deliberately NOT set by that sweep: 241 channels x 48 passes/day sent to
     * origin is precisely the request profile the 404 load-shedding described
     * above punishes, and the sweep has no freshness need the edge copy can't
     * meet. The push path is well under a hundred fetches a day.
     */
    bustCache?: boolean;
  } = {},
): Promise<ClipRssResult> {
  const base = `${FEED_BASE}${encodeURIComponent(platformChannelId)}`;
  const headers = {
    // Identify ourselves. A sweep this size should not look anonymous.
    'user-agent': 'tsubaki-clip-sweep/1.0 (+https://github.com/sushinaito/vspodex)',
    accept: 'application/atom+xml, application/xml;q=0.9',
  };

  // Two attempts. A 404 here is far more often load-shedding than a deleted
  // channel (see the header), and believing the first one costs us the
  // channel for the whole sweep.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (options.signal?.aborted) return { entries: null };
    try {
      // Re-rolled per attempt: a shed response is cacheable too, so reusing
      // the first attempt's URL can hand the retry the same 404 back.
      const url = options.bustCache ? `${base}${cacheBustParam()}` : base;
      const deadline = AbortSignal.timeout(options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);
      const res = await fetch(url, {
        method: 'GET',
        headers,
        signal: options.signal ? AbortSignal.any([options.signal, deadline]) : deadline,
      });

      if (res.ok) return { entries: parseClipRss(await res.text()) };

      if (attempt === 0) {
        await sleep(options.retryDelayMs ?? RETRY_DELAY_MS);
        continue;
      }
      // Persisted across a retry — now it's worth reporting. A genuine 404
      // means the channel was deleted or terminated; the daily licence
      // recheck demotes it.
      log.warn('clip-rss: non-OK after retry', { platformChannelId, status: res.status });
      return { entries: null };
    } catch (err) {
      if (attempt === 0) {
        await sleep(options.retryDelayMs ?? RETRY_DELAY_MS);
        continue;
      }
      log.warn('clip-rss: fetch failed', {
        platformChannelId,
        error: err instanceof Error ? err.message : String(err),
      });
      return { entries: null };
    }
  }
  return { entries: null };
}
