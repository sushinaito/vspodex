/**
 * A post's own picture, read from X's public embed data: the JSON its embed
 * widget renders from (cdn.syndication.twimg.com), the same free, keyless
 * source react-tweet uses. The endpoint reads it for each new source instead
 * of trusting the caller's image_url. On 2026-10-09 four of fifteen items had
 * no picture:
 * - two were text-only posts;
 * - one quoted the post that held the photo;
 * - one had photos Grok never sent.
 *
 * Only pbs.twimg.com URLs come back, the host the page's CSP and NEWS_DB's
 * image_url CHECK already admit.
 */
export interface PostMedia {
  /** The post's first attachment (a photo, or a video's or GIF's still), else the quoted post's. */
  image: string | null;
  /** The author's 400×400 picture: the tile's picture for a post with no media and no member. */
  avatar: string | null;
  /** The author's handle as X reports it. */
  author: string | null;
  /** Every attachment of the post itself (not the quoted post's), in order. */
  media: string[];
}

const MEDIA = /^https:\/\/pbs\.twimg\.com\/(?:media|amplify_video_thumb|ext_tw_video_thumb|tweet_video_thumb)\/[A-Za-z0-9_\-/.]{1,200}$/;
const AVATAR = /^https:\/\/pbs\.twimg\.com\/profile_images\/\d{1,25}\/[A-Za-z0-9_\-.]{1,120}$/;
/** A post's embed JSON is a few KB; anything far larger is not one. */
export const MEDIA_BODY_LIMIT = 262_144;
export const MEDIA_DEADLINE_MS = 4_000;

/** The token the embed widget sends with a status ID (react-tweet's derivation). */
export function syndicationToken(statusId: string): string {
  return ((Number(statusId) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
}

type Media = { media_url_https?: unknown };
type Tweet = { id_str?: unknown; mediaDetails?: Media[]; quoted_tweet?: Tweet; user?: { screen_name?: unknown; profile_image_url_https?: unknown } };

const mediaOf = (tweet: Tweet | undefined) =>
  (Array.isArray(tweet?.mediaDetails) ? tweet.mediaDetails : [])
    .map((m) => m?.media_url_https)
    .filter((url): url is string => typeof url === 'string' && MEDIA.test(url));

/** The picture fields of one post's embed JSON, or null when the JSON is not that post. */
export function mediaFrom(body: unknown, statusId: string): PostMedia | null {
  if (!body || typeof body !== 'object') return null;
  const tweet = body as Tweet;
  if (tweet.id_str !== statusId) return null;
  const raw = tweet.user?.profile_image_url_https;
  const avatar = typeof raw === 'string' ? raw.replace(/_normal(\.[A-Za-z]+)$/, '_400x400$1') : null;
  const handle = tweet.user?.screen_name;
  const media = mediaOf(tweet);
  return {
    image: media[0] ?? mediaOf(tweet.quoted_tweet)[0] ?? null,
    avatar: avatar && AVATAR.test(avatar) ? avatar : null,
    author: typeof handle === 'string' && /^[A-Za-z0-9_]{1,15}$/.test(handle) ? handle : null,
    media,
  };
}

/**
 * How the news writer names itself to X and to the store. Both refuse a request with no User-Agent,
 * and a Worker's fetch sends none: X's embed JSON answers 400 (measured from Cloudflare, 2026-10-09).
 */
export const BOT_USER_AGENT = 'VspoDexBot/1.0 (+https://www.vspodex.app/events)';

/**
 * One post's picture fields from X: null when X has no such post (404, or a
 * tombstone). Throws when X cannot answer now (an error status, an oversized
 * or malformed body, the deadline, or JSON that is not this post).
 */
export async function readPostMedia(
  statusId: string,
  fetchImpl: (url: string, init: RequestInit) => Promise<Response> = fetch,
  deadlineMs = MEDIA_DEADLINE_MS,
): Promise<PostMedia | null> {
  const signal = AbortSignal.timeout(deadlineMs);
  const url = `https://cdn.syndication.twimg.com/tweet-result?id=${statusId}&lang=en&token=${syndicationToken(statusId)}`;
  const response = await fetchImpl(url, { signal, headers: { accept: 'application/json', 'user-agent': BOT_USER_AGENT } });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`X answered ${response.status}`);
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MEDIA_BODY_LIMIT) {
      await reader.cancel().catch(() => {});
      throw new Error('embed JSON too large');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
  const body = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  // X's own answer that the post is gone: no picture. Anything else that is not this post (another
  // post, an error envelope, a changed shape) is a failed read to retry, never "no picture".
  if (body && typeof body === 'object' && (body as { __typename?: unknown }).__typename === 'TweetTombstone') return null;
  const media = mediaFrom(body, statusId);
  if (!media) throw new Error('embed JSON is not this post');
  return media;
}
