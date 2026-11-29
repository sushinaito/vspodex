/**
 * The VSPO roster's own YouTube channel avatars, for the instant reviewer's thumbnail check (Oct 14). Anthropic fetches
 * every image by URL, so no image byte leaves the worker (Render bills its outbound bandwidth). Twitch's image host
 * refuses that fetcher (robots.txt), so each member's YouTube channel avatar is used, read once a day with one
 * channels.list call per 50 channels (one quota unit each, through the shared YouTube admission). Each refresh is
 * admitted first (admit), for its units (Codex round 5 of #1517).
 */
export interface RosterAvatar { channel_id: string; slug: string; name: string; url: string }

export const ROSTER_AVATARS_SQL = `/* roster_avatars */ SELECT c.id channel_id, c.slug, c.display_name name, l.platform_channel_id youtube_id
 FROM public__channel c JOIN public__channel_platform_link l ON l.rowid=(SELECT rowid FROM public__channel_platform_link WHERE channel_id=c.id AND platform='youtube' LIMIT 1)
 WHERE c.is_active=1 AND c.review_status='approved' ORDER BY c.slug LIMIT 60`;

const DAY_MS = 86_400_000;
const RETRY_MS = 1_800_000;
const YOUTUBE_CHANNEL = /^UC[0-9A-Za-z_-]{22}$/;
const SLUG = /^[a-z0-9-]{1,60}$/;
/** A YouTube avatar on the hosts Anthropic may fetch: a path of URL-safe characters and an optional size suffix. */
const YOUTUBE_AVATAR = /^https:\/\/yt3\.(?:ggpht|googleusercontent)\.com\/([A-Za-z0-9_\-/]{1,300}?)(?:=[A-Za-z0-9_-]{1,80})?$/;

/** The avatar at 240 px (about 80 image tokens), or null for any other host or form. */
export function avatarUrl(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  const m = YOUTUBE_AVATAR.exec(url);
  return m ? `${url.slice(0, url.indexOf('/', 8))}/${m[1]}=s240-c-k-c0x00ffffff-no-rj` : null;
}

/** YouTube units the roster avatar refresh may spend a Pacific quota day, across restarts (two channels.list calls a refresh). */
export const AVATAR_UNITS_PER_DAY = 20;
/** Units kept between a refresh and the live-only cliff: the quota snapshot can be 30 s old, and other jobs spend too. */
export const AVATAR_QUOTA_MARGIN = 100;
const QUOTA_DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Whether an avatar refresh may spend these YouTube units now (Codex rounds 5 and 6 of #1517): only in the quota's normal
 * mode, only with room for the refresh and a margin below the live-only cliff (80% of the background allowance), so it
 * never tips live discovery into rationing, and only while a durable counter on Google's Pacific quota day (the
 * snapshot's) stays within AVATAR_UNITS_PER_DAY.
 */
export function createAvatarAdmission(deps: {
  quota(): Promise<{ mode: string; backgroundUnitsUsed: number; backgroundLimit: number; usageDate: string }>;
  /** Take units from the day's durable counter: true while the day's total stays within limit. */
  take(day: string, units: number, limit: number): Promise<boolean>;
}): (units: number) => Promise<boolean> {
  return async units => {
    const q = await deps.quota();
    if (q.mode !== 'normal' || !Number.isSafeInteger(q.backgroundUnitsUsed) || !Number.isSafeInteger(q.backgroundLimit) || q.backgroundLimit <= 0
      || typeof q.usageDate !== 'string' || !QUOTA_DAY.test(q.usageDate)) return false;
    if (!(q.backgroundUnitsUsed + units + AVATAR_QUOTA_MARGIN < q.backgroundLimit * 0.8)) return false;
    return deps.take(q.usageDate, units, AVATAR_UNITS_PER_DAY);
  };
}

export function createRosterAvatars(deps: {
  query(sql: string, params: unknown[]): Promise<Array<Record<string, any>>>;
  /** YouTube channels.list for these channel ids: their profiles by id. */
  fetchProfiles(channelIds: string[]): Promise<Map<string, { avatarUrl: string | null }>>;
  /** Whether a refresh may spend these YouTube units now (the quota's mode and a durable day counter). Absent: always. */
  admit?(units: number): Promise<boolean>;
  now?: () => number;
  log?: { warn(msg: string, fields?: Record<string, unknown>): void };
}): () => Promise<RosterAvatar[]> {
  const now = deps.now ?? Date.now;
  let list: RosterAvatar[] = [];
  /** When the list is next refreshed: a day after a success, 30 minutes after a failure. */
  let due = 0;
  let refreshing: Promise<RosterAvatar[]> | undefined;
  const refresh = async (): Promise<RosterAvatar[]> => {
    try {
      const rows = (await deps.query(ROSTER_AVATARS_SQL, [])).filter(r =>
        typeof r.channel_id === 'string' && typeof r.slug === 'string' && SLUG.test(r.slug) && typeof r.name === 'string' && typeof r.youtube_id === 'string' && YOUTUBE_CHANNEL.test(r.youtube_id));
      const units = Math.ceil(rows.length / 50);
      if (units && deps.admit && !(await deps.admit(units))) throw new Error('youtube quota not admitted');
      const profiles = rows.length ? await deps.fetchProfiles(rows.map(r => r.youtube_id)) : new Map();
      list = rows.flatMap(r => {
        const url = avatarUrl(profiles.get(r.youtube_id)?.avatarUrl);
        return url ? [{ channel_id: r.channel_id, slug: r.slug, name: r.name.slice(0, 100), url }] : [];
      });
      due = now() + DAY_MS;
    } catch (error) {
      due = now() + RETRY_MS;
      deps.log?.warn('instant-review: roster avatars unavailable; keeping the last list', { error: error instanceof Error ? error.message.slice(0, 200) : 'error', kept: list.length });
    }
    return list;
  };
  return () => {
    if (now() < due) return Promise.resolve(list);
    refreshing ??= refresh().finally(() => { refreshing = undefined; });
    return refreshing;
  };
}
