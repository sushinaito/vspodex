/**
 * d1-soak network boundary (worker-batching plan section 6C). Installed as the
 * process fetch before any backend or adapter exists:
 *   - the exact staging D1 URL and the free YouTube RSS feed reach the network,
 *     never following a redirect;
 *   - YouTube Data API calls get answers from a local mirror of stored staging
 *     rows (their admissions still go to staging D1 first, so they are real);
 *   - everything else (Twitch, Discord, Gemini, revalidation, the hub, any other
 *     host) is refused and counted.
 * Nothing here reads a credential; the YouTube key it sets is fake.
 */
export const SOAK_D1_URL = 'https://staging.vspodex.app/api/internal/d1';
export const SOAK_YOUTUBE_KEY = 'd1-soak-mirror-key';

export interface MirrorChannel { platformChannelId: string; title: string; description: string | null; avatarUrl: string | null; bannerUrl: string | null }
export interface MirrorStream {
  platformChannelId: string; platformVideoId: string; title: string; description: string | null;
  status: 'live' | 'scheduled' | 'ended'; scheduledStartAt: string | null; actualStartAt: string | null; actualEndAt: string | null;
  concurrentViewers: number | null; thumbnailUrl: string | null;
}
/** A stored live or scheduled stream; no owner when its channel has no YouTube link. */
export type MirrorUnended = Omit<MirrorStream, 'platformChannelId'> & { platformChannelId: string | null };
export interface MirrorSource {
  channels: MirrorChannel[];
  /** Per link, the ten uploads the poll reads. */
  streams: MirrorStream[];
  /** Every stored live or scheduled stream, answered by id (status frames, the stale repair). */
  unended: MirrorUnended[];
}
export interface RouterCounts { d1: number; rss: number; mirror: Record<string, number>; refused: Record<string, number> }

/** Stored text timestamps (microseconds) as the API's millisecond ISO form. */
const apiTime = (value: string | null) => value === null ? undefined : new Date(value.replace(/(\.\d{3})\d*Z$/, '$1Z')).toISOString();
const STATUS_ORDER = { live: 0, scheduled: 1, ended: 2 } as const;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const notFound = (reason: string) => json({ error: { code: 404, message: reason, errors: [{ reason }] } }, 404);

export function createYouTubeMirror(source: MirrorSource) {
  const channels = new Map(source.channels.map(channel => [channel.platformChannelId, channel] as const));
  const videos = new Map<string, MirrorUnended>();
  const uploads = new Map<string, MirrorStream[]>();
  for (const stream of source.streams) {
    if (!Object.hasOwn(STATUS_ORDER, stream.status)) throw new Error('d1-soak mirror: unknown stream status');
    // The adapter reads a video as ended only when it has an actual end time.
    if (stream.status === 'ended' && stream.actualEndAt === null) throw new Error('d1-soak mirror: an ended stream with no end');
    if (!videos.has(stream.platformVideoId)) videos.set(stream.platformVideoId, stream);
    uploads.set(stream.platformChannelId, [...uploads.get(stream.platformChannelId) ?? [], stream]);
  }
  for (const stream of source.unended) {
    if (stream.status !== 'live' && stream.status !== 'scheduled') throw new Error('d1-soak mirror: unknown by-id stream status');
    if (!videos.has(stream.platformVideoId)) videos.set(stream.platformVideoId, stream);
  }
  const latest = (s: MirrorStream) => s.actualEndAt ?? s.actualStartAt ?? s.scheduledStartAt ?? '';
  // Live and scheduled first, then the newest ended, like a fresh uploads page.
  for (const list of uploads.values()) list.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status]
    || latest(b).localeCompare(latest(a)) || a.platformVideoId.localeCompare(b.platformVideoId));

  // An id the mirror does not hold (a clip upload or a clip source) is left out,
  // as YouTube leaves out a deleted or private video: nothing is made up for it,
  // so clip ingest keeps the feed's metadata exactly as when quota is short.
  // Provider times are only the stored ones: a start or end made up from another
  // column would raise the evidence and let the strict apply unhide a row.
  const video = (id: string) => {
    const stored = videos.get(id);
    if (!stored) return [];
    const live = stored.status === 'live';
    return [{
      id,
      snippet: {
        ...(stored.platformChannelId === null ? {} : { channelId: stored.platformChannelId }),
        title: stored.title, ...(stored.description === null ? {} : { description: stored.description }),
        publishedAt: apiTime(stored.actualStartAt ?? stored.scheduledStartAt),
        liveBroadcastContent: live ? 'live' : stored.status === 'scheduled' ? 'upcoming' : 'none',
        ...(stored.thumbnailUrl ? { thumbnails: { high: { url: stored.thumbnailUrl } } } : {}),
      },
      status: { privacyStatus: 'public', uploadStatus: 'processed', embeddable: true },
      contentDetails: { duration: 'P0D' },
      liveStreamingDetails: {
        ...(stored.scheduledStartAt ? { scheduledStartTime: apiTime(stored.scheduledStartAt) } : {}),
        ...(stored.status !== 'scheduled' && stored.actualStartAt ? { actualStartTime: apiTime(stored.actualStartAt) } : {}),
        ...(stored.status === 'ended' && stored.actualEndAt ? { actualEndTime: apiTime(stored.actualEndAt) } : {}),
        ...(live && stored.concurrentViewers !== null ? { concurrentViewers: String(stored.concurrentViewers) } : {}),
      },
    }];
  };

  return {
    respond(url: URL): Response {
      const endpoint = url.pathname.replace(/^\/youtube\/v3\//, '');
      if (endpoint === 'channels') {
        const ids = (url.searchParams.get('id') ?? '').split(',').filter(Boolean);
        return json({ items: ids.filter(id => channels.has(id)).map(id => {
          const c = channels.get(id)!;
          return { id, snippet: { title: c.title, ...(c.description === null ? {} : { description: c.description }),
            ...(c.avatarUrl ? { thumbnails: { high: { url: c.avatarUrl } } } : {}) },
          contentDetails: { relatedPlaylists: { uploads: 'UU' + id.slice(2) } },
          ...(c.bannerUrl ? { brandingSettings: { image: { bannerExternalUrl: c.bannerUrl } } } : {}) };
        }) });
      }
      if (endpoint === 'playlistItems') {
        const playlist = url.searchParams.get('playlistId') ?? '';
        const channel = playlist.startsWith('UU') ? 'UC' + playlist.slice(2) : '';
        // An unknown playlist fails as at YouTube, so no empty snapshot can end a stored stream.
        if (!channels.has(channel)) return notFound('playlistNotFound');
        const max = Math.min(Math.max(Number.parseInt(url.searchParams.get('maxResults') ?? '5', 10) || 5, 1), 50);
        return json({ items: (uploads.get(channel) ?? []).slice(0, max).map((s, position) => ({
          snippet: { title: s.title, position, resourceId: { videoId: s.platformVideoId } },
          contentDetails: { videoId: s.platformVideoId, videoPublishedAt: apiTime(s.actualStartAt ?? s.scheduledStartAt) },
        })) });
      }
      if (endpoint === 'videos') return json({ items: (url.searchParams.get('id') ?? '').split(',').filter(Boolean).slice(0, 50).flatMap(video) });
      return notFound('notMirrored');
    },
  };
}

const exact = (url: URL, host: string, path: string) => url.protocol === 'https:' && url.host === host && !url.username && !url.password && url.pathname === path;

export function createProviderRouter(options: { network: typeof fetch }) {
  const counts: RouterCounts = { d1: 0, rss: 0, mirror: {}, refused: {} };
  let mirror: ReturnType<typeof createYouTubeMirror> | undefined;
  const refuse = (host: string, reason: string): never => {
    counts.refused[host] = (counts.refused[host] ?? 0) + 1;
    throw new TypeError(`d1-soak: request to ${host || 'an invalid URL'} refused (${reason})`);
  };
  // fetch follows redirects inside itself, past this router: refuse them, whatever
  // the caller or its Request asked for, so a 3xx fails rather than reaching an
  // unrouted host (init members override the Request's own).
  const send = (input: Parameters<typeof fetch>[0], init?: RequestInit) => options.network(input, { ...init, redirect: 'error' });
  const route = async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    let url: URL;
    try { url = new URL(input instanceof Request ? input.url : String(input)); } catch { return refuse('', 'invalid URL'); }
    if (exact(url, 'staging.vspodex.app', '/api/internal/d1') && !url.search && !url.hash) { counts.d1++; return send(input, init); }
    if (exact(url, 'www.youtube.com', '/feeds/videos.xml')) { counts.rss++; return send(input, init); }
    if (url.protocol === 'https:' && url.host === 'www.googleapis.com' && !url.username && !url.password && url.pathname.startsWith('/youtube/v3/')) {
      if (!mirror) return refuse(url.hostname, 'the mirror is not loaded');
      const op = url.pathname.slice('/youtube/v3/'.length) + '.list';
      counts.mirror[op] = (counts.mirror[op] ?? 0) + 1;
      return mirror.respond(url);
    }
    return refuse(url.hostname, 'not staging D1, RSS or the YouTube mirror');
  };
  return {
    fetch: route as typeof fetch,
    setMirror(source: MirrorSource) { mirror = createYouTubeMirror(source); },
    counts: (): RouterCounts => ({ d1: counts.d1, rss: counts.rss, mirror: { ...counts.mirror }, refused: { ...counts.refused } }),
  };
}
export type ProviderRouter = ReturnType<typeof createProviderRouter>;

/** Names never allowed to be set for a soak: provider credentials, webhooks,
 * PostgreSQL URLs, error reporting (Sentry sends without fetch) and hosted Auth. */
const REFUSED = /^(?:YOUTUBE_API_KEYS?|TWITCH_CLIENT_(?:ID|SECRET)|DISCORD_WEBHOOK_URL(?:_[A-Z]+)?|GEMINI_API_KEY|DATABASE_URL|GROK_CORRECTIONS_DATABASE_URL|SENTRY_DSN|SUPABASE_AUTH_ADMIN_KEY|D1_AUTH_SYNC_SOURCE_URL|WEBSUB_SECRET|INTERNAL_API_SECRET)$|(?:API_KEYS?|SECRET|TOKEN|WEBHOOK_URL|DSN)$/;

/** Refuse before anything is constructed; the message names variables, never values. */
export function assertSoakEnvironment(env: NodeJS.ProcessEnv): void {
  if (env.WORKER_DATABASE_BACKEND !== 'd1' || env.D1_WORKER_URL !== SOAK_D1_URL) {
    throw new Error(`d1-soak runs only against staging D1: WORKER_DATABASE_BACKEND=d1 and D1_WORKER_URL=${SOAK_D1_URL}`);
  }
  const set = Object.keys(env).filter(name => name !== 'D1_WORKER_SECRET' && REFUSED.test(name) && Boolean(env[name])).sort();
  if (set.length) throw new Error(`d1-soak refuses real provider secrets, webhooks, PostgreSQL URLs and error reporting; unset: ${set.join(', ')}`);
}
