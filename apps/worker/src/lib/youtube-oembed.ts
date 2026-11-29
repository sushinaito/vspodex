/**
 * Confirms a YouTube video's availability through the public oEmbed endpoint, for the archive-availability lane.
 *
 * The lane asks only about ids that videos.list left out (for an API key, a private or deleted video), so oEmbed is
 * an independent second source, never the only one. Observed on 2026-11-06 (pr2-plan.md): a private archive answers
 * 403, a removed one 404, public and members-only videos 200, and a never-existing id 400.
 *
 * - 200 → 'available', 403 → 'private', 404 → 'removed'.
 * - Anything else is 'unjudged': 401 (embedding disabled), 400, 429, 5xx, a redirect (not followed), a network error,
 *   the 3 s timeout, or a malformed id (no request is sent).
 * - Only the status line is read; the body is released unread.
 * - Requests are spaced at least 250 ms apart per confirmer. The caller bounds how many it sends.
 * - A caller abort rejects, so a run that is stopping ends instead of judging.
 * - Node only (the Render daemon): it sets a browser User-Agent, which the Workers runtime would not send.
 */
export const OEMBED_TIMEOUT_MS = 3_000;
export const OEMBED_MIN_INTERVAL_MS = 250;
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

export type OEmbedVerdict = 'available' | 'private' | 'removed' | 'unjudged';
export interface OEmbedAnswer {
  verdict: OEmbedVerdict;
  /** The HTTP status, or null when no response came back. */
  status: number | null;
}
export interface YouTubeOEmbed {
  check(videoId: string, signal: AbortSignal): Promise<OEmbedAnswer>;
}

export interface YouTubeOEmbedDeps {
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function verdictFor(status: number): OEmbedVerdict {
  if (status === 200) return 'available';
  if (status === 403) return 'private';
  if (status === 404) return 'removed';
  return 'unjudged';
}

export function createYouTubeOEmbed(deps: YouTubeOEmbedDeps = {}): YouTubeOEmbed {
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  let lastAt = -Infinity;

  return {
    async check(videoId, signal) {
      if (signal.aborted) throw signal.reason;
      if (typeof videoId !== 'string' || !VIDEO_ID.test(videoId)) return { verdict: 'unjudged', status: null };
      const wait = lastAt + OEMBED_MIN_INTERVAL_MS - now();
      if (wait > 0) await sleep(wait, signal);
      if (signal.aborted) throw signal.reason;
      lastAt = now();
      const url = `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}`;
      const timeout = AbortSignal.timeout(OEMBED_TIMEOUT_MS);
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: 'GET',
          headers: { 'user-agent': USER_AGENT, accept: 'application/json' },
          redirect: 'manual',
          signal: AbortSignal.any([signal, timeout]),
        });
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        void error;
        return { verdict: 'unjudged', status: null };
      }
      try { await response.body?.cancel(); } catch { /* the status is all that is read */ }
      return { verdict: verdictFor(response.status), status: response.status };
    },
  };
}
