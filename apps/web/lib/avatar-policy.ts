/** Exact hosts allowed by the existing img-src policy. No proxy or probes. */
export const AVATAR_HOSTS = [
  'yt3.ggpht.com', 'yt3.googleusercontent.com', 'i.ytimg.com', 'static-cdn.jtvnw.net',
  'lh3.googleusercontent.com', 'cdn.discordapp.com', 'avatars.githubusercontent.com',
] as const;

export function isAllowedAvatarUrl(value: string | null | undefined): boolean {
  if (!value) return true;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
    if ((AVATAR_HOSTS as readonly string[]).includes(url.hostname)) return true;
    const own = process.env.NEXT_PUBLIC_SUPABASE_URL;
    return Boolean(own && url.origin === new URL(own).origin);
  } catch {
    return false;
  }
}

/** A legacy URL may be preserved while changing unrelated profile fields. */
export function isAllowedAvatarChange(value: string | null, previous: string | null): boolean {
  return value === previous || isAllowedAvatarUrl(value);
}
