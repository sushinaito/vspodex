/**
 * Viewer-supplied multi-view sources ("add by link").
 *
 * Collaborator detection is automated and can miss a POV. Rather than wait
 * for the reviewers, a viewer can paste the missing stream's YouTube or
 * Twitch link into the watch-page picker and get the same tile a detected
 * collaborator would have.
 *
 * Everything here is client-side and quota-free: a link becomes a platform
 * embed and nothing else. It is never written to the database, never looked
 * up through the YouTube Data API, and never embeds an arbitrary URL — only
 * an identifier that passed the strict patterns below reaches an iframe.
 *
 * The tile's candidate ID encodes the whole source (`link-yt-<videoId>`,
 * `link-tw-<login>`, `link-twv-<vodId>`), so a stored layout can rebuild the
 * tile from its ID alone and needs no extra persisted payload.
 */

export type MultiViewLink =
  | { platform: 'youtube'; videoId: string }
  | { platform: 'twitch'; channel: string }
  | { platform: 'twitch'; video: string };

export type MultiViewLinkParse =
  | { ok: true; link: MultiViewLink }
  /** `channel` = a YouTube channel page, which cannot be embedded as live. */
  | { ok: false; reason: 'invalid' | 'channel' };

const YOUTUBE_VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const TWITCH_LOGIN = /^[a-z0-9_]{1,25}$/;
const TWITCH_VOD_ID = /^\d{1,12}$/;

const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
]);
const TWITCH_HOSTS = new Set(['twitch.tv', 'www.twitch.tv', 'm.twitch.tv', 'go.twitch.tv']);

/** Paths that precede a video ID on YouTube hosts. */
const YOUTUBE_ID_PATHS = new Set(['live', 'shorts', 'embed', 'v', 'e']);
/** Channel-page paths: valid YouTube URLs that name no single broadcast. */
const YOUTUBE_CHANNEL_PATHS = new Set(['channel', 'c', 'user']);
/** Twitch prefixes whose second segment is the channel login. */
const TWITCH_CHANNEL_PREFIXES = new Set(['popout', 'embed', 'moderator']);
/** First path segments that are Twitch site pages rather than channels. */
const TWITCH_RESERVED = new Set([
  'directory', 'videos', 'search', 'settings', 'downloads', 'jobs', 'turbo',
  'subscriptions', 'inventory', 'wallet', 'drops', 'friends', 'messages',
  'payments', 'prime', 'store', 'p', 'u', 'login', 'signup', 'following',
  'team', 'clip', 'clips', 'broadcast', 'dashboard', 'bits', 'redeem',
  'collections', 'category', 'user', 'privacy', 'legal', 'help',
]);
/** Channel sub-pages that still mean "watch this channel live". */
const TWITCH_CHANNEL_TABS = new Set(['', 'home', 'about', 'schedule', 'videos', 'chat']);

/**
 * Watch-page paths (ours, a preview or a mirror — any host), optionally
 * locale-prefixed. Only the validated YouTube ID is used, never the URL.
 * Twitch watch paths carry a broadcast ID, which cannot be embedded.
 */
const OWN_WATCH_PATH = /^\/(?:[a-z]{2}(?:-[a-z]{2,4})?\/)?watch\/youtube\/([A-Za-z0-9_-]{11})\/?$/i;

const INVALID: MultiViewLinkParse = { ok: false, reason: 'invalid' };

/**
 * Accepts a bare link or pasted share text ("title https://youtu.be/…"):
 * the first embeddable link wins. A YouTube channel page is reported
 * separately so the picker can say what to paste instead.
 */
export function parseMultiViewLink(input: string): MultiViewLinkParse {
  if (input.length > 2000) return INVALID;
  let failure = INVALID;
  for (const token of input.trim().split(/\s+/).slice(0, 20)) {
    const parsed = parseToken(token);
    if (parsed.ok) return parsed;
    if (parsed.reason === 'channel') failure = parsed;
  }
  return failure;
}

function parseToken(token: string): MultiViewLinkParse {
  const text = token.replace(/^[<"'(「]+|[>"')」]+$/g, '');
  if (!text) return INVALID;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return INVALID;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return INVALID;
  const host = url.hostname.toLowerCase();
  const segments = url.pathname.split('/').filter(Boolean);

  if (host === 'youtu.be') {
    return youtube(segments[0]);
  }
  if (YOUTUBE_HOSTS.has(host)) {
    const first = segments[0] ?? '';
    if (first === 'watch') return youtube(url.searchParams.get('v'));
    if (YOUTUBE_ID_PATHS.has(first)) return youtube(segments[1]);
    if (first.startsWith('@') || YOUTUBE_CHANNEL_PATHS.has(first)) {
      return { ok: false, reason: 'channel' };
    }
    return INVALID;
  }
  if (host === 'player.twitch.tv') {
    const video = url.searchParams.get('video')?.replace(/^v/, '');
    if (video) return twitchVideo(video);
    return twitchChannel(url.searchParams.get('channel'));
  }
  if (TWITCH_HOSTS.has(host)) {
    const [first = '', second = '', third = ''] = segments.map((s) => s.toLowerCase());
    if (first === 'videos') return twitchVideo(second);
    if (TWITCH_CHANNEL_PREFIXES.has(first)) return twitchChannel(second);
    if (TWITCH_RESERVED.has(first)) return INVALID;
    // Legacy VOD forms: /<login>/v/<id> and /<login>/video/<id>.
    if (second === 'v' || second === 'video') return twitchVideo(third);
    if (!TWITCH_CHANNEL_TABS.has(second)) return INVALID;
    return twitchChannel(first);
  }
  const own = OWN_WATCH_PATH.exec(url.pathname);
  if (own) return youtube(own[1]);
  return INVALID;
}

function youtube(id: string | null | undefined): MultiViewLinkParse {
  return id && YOUTUBE_VIDEO_ID.test(id) ? { ok: true, link: { platform: 'youtube', videoId: id } } : INVALID;
}

function twitchChannel(login: string | null | undefined): MultiViewLinkParse {
  const normalized = login?.toLowerCase();
  return normalized && TWITCH_LOGIN.test(normalized)
    ? { ok: true, link: { platform: 'twitch', channel: normalized } }
    : INVALID;
}

function twitchVideo(id: string | null | undefined): MultiViewLinkParse {
  return id && TWITCH_VOD_ID.test(id) ? { ok: true, link: { platform: 'twitch', video: id } } : INVALID;
}

const YOUTUBE_PREFIX = 'link-yt-';
const TWITCH_CHANNEL_PREFIX = 'link-tw-';
const TWITCH_VIDEO_PREFIX = 'link-twv-';

export function multiViewLinkId(link: MultiViewLink): string {
  if (link.platform === 'youtube') return YOUTUBE_PREFIX + link.videoId;
  return 'channel' in link ? TWITCH_CHANNEL_PREFIX + link.channel : TWITCH_VIDEO_PREFIX + link.video;
}

export function isMultiViewLinkId(id: string): boolean {
  return id.startsWith('link-');
}

/** Inverse of {@link multiViewLinkId}. Stored layouts are untrusted: revalidate every ID. */
export function multiViewLinkFromId(id: string): MultiViewLink | null {
  if (id.startsWith(YOUTUBE_PREFIX)) {
    const parsed = youtube(id.slice(YOUTUBE_PREFIX.length));
    return parsed.ok ? parsed.link : null;
  }
  if (id.startsWith(TWITCH_VIDEO_PREFIX)) {
    const parsed = twitchVideo(id.slice(TWITCH_VIDEO_PREFIX.length));
    return parsed.ok ? parsed.link : null;
  }
  if (id.startsWith(TWITCH_CHANNEL_PREFIX)) {
    const login = id.slice(TWITCH_CHANNEL_PREFIX.length);
    // Logins are stored lowercased; anything else did not come from us.
    if (login !== login.toLowerCase()) return null;
    const parsed = twitchChannel(login);
    return parsed.ok ? parsed.link : null;
  }
  return null;
}
