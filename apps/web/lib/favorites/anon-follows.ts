/**
 * Zero-login anonymous channel follows persisted in `localStorage`.
 *
 * Allows signed-out visitors to follow channels immediately (lighting up Home
 * live cards and powering the signed-out `/favorites` view) with zero server
 * round-trips, DB writes, or CDN fragmentation. First-run `/welcome`
 * onboarding pre-selects them and removes only the ones it saved to the
 * account; the rest stay on this device.
 */
import { isUuid } from '@/lib/utils';

export const ANON_FOLLOWS_STORAGE_KEY = 'ts-anon-follows';
export const ANON_FOLLOWS_CHANGE_EVENT = 'ts-anon-follows-change';
export const MAX_ANON_FOLLOWS = 100;

function sanitizeIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (out.length >= MAX_ANON_FOLLOWS) break;
    if (typeof item !== 'string' || !isUuid(item)) continue;
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

export function readAnonFollows(): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(ANON_FOLLOWS_STORAGE_KEY);
    if (!raw) return [];
    return sanitizeIds(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function writeAnonFollows(ids: readonly string[]): string[] {
  const clean = sanitizeIds([...ids]);
  if (typeof window === 'undefined') return clean;
  try {
    if (clean.length === 0) {
      window.localStorage.removeItem(ANON_FOLLOWS_STORAGE_KEY);
    } else {
      window.localStorage.setItem(ANON_FOLLOWS_STORAGE_KEY, JSON.stringify(clean));
    }
    window.dispatchEvent(new Event(ANON_FOLLOWS_CHANGE_EVENT));
  } catch {
    // Storage blocked (private browsing / quota); stay silent.
  }
  return clean;
}

export function toggleAnonFollow(
  channelId: string,
  intent?: 'follow' | 'unfollow',
): { favorited: boolean; ids: string[] } {
  const current = readAnonFollows();
  if (!isUuid(channelId)) {
    return { favorited: false, ids: current };
  }
  const has = current.includes(channelId);
  const wantFollow = intent === 'follow' ? true : intent === 'unfollow' ? false : !has;

  if (wantFollow) {
    if (has) return { favorited: true, ids: current };
    if (current.length >= MAX_ANON_FOLLOWS) return { favorited: false, ids: current };
    const next = writeAnonFollows([...current, channelId]);
    return { favorited: next.includes(channelId), ids: next };
  }

  if (!has) return { favorited: false, ids: current };
  const next = writeAnonFollows(current.filter((id) => id !== channelId));
  return { favorited: false, ids: next };
}

/**
 * Remove only the given ids, e.g. the follows onboarding just saved to the
 * account. Guest follows that were not imported (over the onboarding cap,
 * unticked, or not offered there) stay on this device.
 */
export function removeAnonFollows(ids: readonly string[]): string[] {
  const drop = new Set(ids);
  return writeAnonFollows(readAnonFollows().filter((id) => !drop.has(id)));
}

export function clearAnonFollows(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(ANON_FOLLOWS_STORAGE_KEY);
    window.dispatchEvent(new Event(ANON_FOLLOWS_CHANGE_EVENT));
  } catch {
    // ignore
  }
}
