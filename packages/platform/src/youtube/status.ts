import { YouTubeClient } from './client';
import type { YouTubeDispatchAuthorization } from './admission';

export type YouTubeStatusCandidate = readonly [video: string, channel: string, state: 0 | 1];
export interface YouTubeStatusObservation {
  video: string;
  channel: string;
  start: string | null;
  end: string | null;
  archive: boolean;
}
const iso = (s: unknown): s is string => typeof s === 'string'
  && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(s) && Number.isFinite(Date.parse(s));
const CHANNEL = /^UC[A-Za-z0-9_-]{22}$/;
const PRIVACY = new Set<unknown>(['public', 'unlisted', 'private']);
const UPLOAD_EXCLUDED = new Set<unknown>(['failed', 'rejected', 'deleted']);

/** A broadcast of the expected owner that ended while the video cannot be
 * shown publicly (unlisted, private, non-embeddable or failed upload). */
export interface YouTubeStatusWithdrawn {
  video: string;
  channel: string;
  start: string;
  end: string;
}

/**
 * Observations plus the requested IDs whose returned data could not be judged
 * (malformed identity/status or invalid lifecycle timestamps, or any ID left
 * unobserved by an anomalous response). An ID in neither list received a
 * definitive negative answer: not returned, private, non-embeddable, failed
 * upload or a different owner. Of those, `withdrawn` also carries a valid
 * provider end, and `missing` lists the IDs the response did not return at all
 * (private or deleted); an anomalous response lists none.
 */
export interface YouTubeStatusResult {
  observations: YouTubeStatusObservation[];
  invalid: string[];
  withdrawn: YouTubeStatusWithdrawn[];
  missing: string[];
}

/** One bounded chunk. Omission/private/malformed identity is not an observation. */
export async function fetchYouTubeStatus(
  candidates: readonly YouTubeStatusCandidate[], apiKey: string, authorization: YouTubeDispatchAuthorization,
  signal: AbortSignal, request?: typeof fetch,
): Promise<YouTubeStatusObservation[]> {
  return (await fetchYouTubeStatusDetailed(candidates, apiKey, authorization, signal, request)).observations;
}

export async function fetchYouTubeStatusDetailed(
  candidates: readonly YouTubeStatusCandidate[], apiKey: string, authorization: YouTubeDispatchAuthorization,
  signal: AbortSignal, request?: typeof fetch,
): Promise<YouTubeStatusResult> {
  if (!candidates.length || candidates.length > 50) throw new Error('YouTube status chunk must contain 1–50 IDs');
  const client = new YouTubeClient({ apiKeys: [apiKey], requireAdmission: true, requestTimeoutMs: 3000, maxResponseBytes: 32768, fetch: request });
  const url = client.buildUrl('/videos', { id: candidates.map(c => c[0]).join(','),
    part: 'snippet,status,liveStreamingDetails',
    fields: 'items(id,snippet(channelId),status(privacyStatus,uploadStatus,embeddable),liveStreamingDetails(actualStartTime,actualEndTime))',
  });
  const data = await client.callJson<{ items?: unknown[] }>(url, 'videos.list', signal, authorization);
  if (!data || !Array.isArray(data.items) || data.items.length > candidates.length) throw new Error('Malformed status response');
  const expected = new Map(candidates.map(c => [c[0], c[1]]));
  const seen = new Set<string>();
  const result: YouTubeStatusObservation[] = [];
  const withdrawn: YouTubeStatusWithdrawn[] = [];
  const invalid = new Set<string>();
  let anomalous = false;
  for (const raw of data.items) {
    const v = raw as any;
    // Unattributable, duplicate or unrequested items make every unobserved ID
    // in this chunk unjudgeable rather than a definitive omission.
    if (!v || typeof v.id !== 'string' || seen.has(v.id) || !expected.has(v.id)) { anomalous = true; continue; }
    seen.add(v.id);
    // Each exclusion must rest on a well-formed field. Anything else that
    // prevents an observation is unjudgeable, not a definitive negative.
    const owner = v.snippet?.channelId, privacy = v.status?.privacyStatus, embeddable = v.status?.embeddable;
    const ownerKnown = typeof owner === 'string' && CHANNEL.test(owner);
    const privacyKnown = PRIVACY.has(privacy);
    const embeddableKnown = typeof embeddable === 'boolean';
    const live = v.liveStreamingDetails;
    if ((ownerKnown && owner !== expected.get(v.id)) || (privacyKnown && privacy !== 'public')
      || (embeddableKnown && !embeddable) || UPLOAD_EXCLUDED.has(v.status?.uploadStatus)) {
      // Still a definitive negative; an end the expected owner reported is not
      // required to be publicly visible to prove the broadcast is over.
      if (ownerKnown && owner === expected.get(v.id) && iso(live?.actualStartTime) && iso(live?.actualEndTime)
        && Date.parse(live.actualEndTime) >= Date.parse(live.actualStartTime)) {
        withdrawn.push({ video: v.id, channel: owner, start: live.actualStartTime, end: live.actualEndTime });
      }
      continue;
    }
    if (!ownerKnown || !privacyKnown || !embeddableKnown) { invalid.add(v.id); continue; }
    if (live?.actualEndTime != null && (!iso(live.actualEndTime) || !iso(live.actualStartTime)
      || Date.parse(live.actualEndTime) < Date.parse(live.actualStartTime))) { invalid.add(v.id); continue; }
    if (live?.actualStartTime != null && !iso(live.actualStartTime)) { invalid.add(v.id); continue; }
    result.push({ video: v.id, channel: v.snippet.channelId, start: live?.actualStartTime ?? null,
      end: live?.actualEndTime ?? null, archive: v.status.uploadStatus === 'processed' });
  }
  if (anomalous) {
    const observed = new Set(result.map(o => o.video));
    for (const [id] of candidates) if (!observed.has(id)) invalid.add(id);
    // Nothing unobserved was judged, so nothing is proven over either.
    return { observations: result, invalid: [...invalid], withdrawn: [], missing: [] };
  }
  return { observations: result, invalid: [...invalid], withdrawn,
    missing: candidates.map(c => c[0]).filter(id => !seen.has(id)) };
}
