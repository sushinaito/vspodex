import { thumbAt } from '@/lib/img';

// Long enough to tolerate a slow i.ytimg round-trip, short enough that a
// hanging probe can't push the share card past a crawler's patience.
const PROBE_TIMEOUT_MS = 2_500;

/**
 * Choose the widest 16:9 thumbnail variant that actually exists.
 *
 * Background: `og:image` used to point straight at the stored thumbnail, and
 * the poller stores `hqdefault.jpg` — always 480×360, i.e. a 4:3 frame with the
 * 16:9 content letterboxed inside it. Every Discord embed therefore carried
 * hard black bars top and bottom. YouTube's own share card uses `maxresdefault`
 * (1280×720, true 16:9) for exactly that reason.
 *
 * `maxresdefault` is not guaranteed to exist, though, so it has to be probed:
 * a missing variant 404s and would leave the card with no image at all. The
 * `hqdefault` fallback still has bars baked into its pixels — the caller is
 * responsible for cover-cropping them off.
 *
 * Twitch live `previews-ttv` URLs are a straight size rewrite. Stored
 * `cf_vods` assets can expire after the archive disappears; passing those to
 * ImageResponse can fail its streamed PNG render. Use the branded panel for
 * that URL family without probing, even if a particular VOD still exists.
 */
export async function pickOgThumbnail(
  stored: string | null | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  if (!stored) return null;
  try {
    const url = new URL(stored);
    if (url.hostname === 'static-cdn.jtvnw.net' && url.pathname.startsWith('/cf_vods/')) {
      return null;
    }
  } catch {
    // Preserve the existing handling of unrecognised thumbnail strings.
  }
  const maxres = thumbAt(stored, 'maxres');
  if (!maxres) return stored;
  if (!maxres.includes('i.ytimg.com')) return maxres;
  try {
    const res = await fetchImpl(maxres, {
      method: 'HEAD',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (res.ok) return maxres;
  } catch {
    // Timeout or network error — fall through rather than failing the card.
  }
  return thumbAt(stored, 'hq') ?? stored;
}
