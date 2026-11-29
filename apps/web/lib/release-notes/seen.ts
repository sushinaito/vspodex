/**
 * Browser-side "have I seen the newest notes?" state for the sidebar dot.
 * Dependency-free on purpose: the rail loads on every page.
 *
 * - `ts-updates-seen`: newest release date this browser has shown on /updates.
 * - `ts-updates-latest`: newest published date learnt from /api/updates/latest,
 *   when it was learnt (`at`) and when a check was last attempted (`tried`).
 *
 * Each record has exactly one writer, each under its own browser-wide Web
 * Lock, so tabs cannot interleave their read-modify-writes (separate locks:
 * a slow /latest request must neither delay a page view's "seen" write nor be
 * skipped because a page view briefly holds a shared lock):
 * - `latest` is written only by the /latest check (never by a page view, which
 *   could otherwise erase another tab's reservation);
 * - `seen` is written only by /updates, and only ever moves forward.
 * A page never needs to raise `latest`: showing release X sets seen ≥ X.
 *
 * Request bound: at most one /latest request per browser per six hours after a
 * success, per 30 minutes after a failure; the attempt is recorded before the
 * request is sent. Without working localStorage or Web Locks the bound cannot
 * be kept, so this optional feature is off (no request, no dot).
 *
 * Release ids are JST dates (YYYY-MM-DD), so string order is date order.
 */

export const RELEASE_SEEN_KEY = 'ts-updates-seen';
const LATEST_KEY = 'ts-updates-latest';
const LATEST_LOCK = 'ts-updates-latest-check';
const SEEN_LOCK = 'ts-updates-seen-write';
const SUCCESS_TTL_MS = 6 * 60 * 60 * 1000;
const FAILURE_BACKOFF_MS = 30 * 60 * 1000;

/** Fired (and listened for) whenever either value changes in this tab. */
export const RELEASE_STATE_EVENT = 'ts-updates-state';

type Latest = { id: string | null; at: number; tried: number };

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string): boolean {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function readLatest(): Latest | null {
  try {
    const parsed = JSON.parse(read(LATEST_KEY) ?? 'null') as Partial<Latest> | null;
    if (!parsed) return null;
    return {
      id: typeof parsed.id === 'string' ? parsed.id : null,
      at: typeof parsed.at === 'number' ? parsed.at : 0,
      tried: typeof parsed.tried === 'number' ? parsed.tried : 0,
    };
  } catch {
    return null;
  }
}

function writeLatest(latest: Latest): boolean {
  const ok = write(LATEST_KEY, JSON.stringify(latest));
  window.dispatchEvent(new Event(RELEASE_STATE_EVENT));
  return ok;
}

type LockManager = {
  request(name: string, options: { ifAvailable?: boolean }, callback: (lock: unknown) => Promise<void>): Promise<void>;
};

function lockManager(): LockManager | undefined {
  return (globalThis.navigator as { locks?: LockManager } | undefined)?.locks;
}

/** Storage and Web Locks both work; otherwise the dot feature stays off. */
function supported(): boolean {
  return !!lockManager() && write('ts-updates-probe', '1');
}

/** The visitor just saw /updates with `id` as its newest release. */
export async function markReleaseSeen(id: string): Promise<void> {
  const locks = lockManager();
  if (!locks || !supported()) return;
  await locks.request(SEEN_LOCK, {}, async () => {
    const seen = read(RELEASE_SEEN_KEY);
    if (!seen || id > seen) write(RELEASE_SEEN_KEY, id);
  });
  window.dispatchEvent(new Event(RELEASE_STATE_EVENT));
}

/** True only when a release newer than the newest one shown here is known. */
export function hasUnseenRelease(): boolean {
  if (!lockManager()) return false;
  const latest = readLatest()?.id;
  if (!latest) return false;
  const seen = read(RELEASE_SEEN_KEY);
  return !seen || latest > seen;
}

function checkDue(now: number): boolean {
  const latest = readLatest();
  if (!latest) return true;
  // A clock moved backwards is treated as due rather than frozen forever.
  if (latest.at > now || latest.tried > now) return true;
  return now - latest.at > SUCCESS_TTL_MS && now - latest.tried > FAILURE_BACKOFF_MS;
}

async function checkNow(): Promise<void> {
  const now = Date.now();
  if (!checkDue(now)) return;
  const previous = readLatest();
  // Reserve before sending: a failure or a crash still counts as an attempt.
  if (!writeLatest({ id: previous?.id ?? null, at: previous?.at ?? 0, tried: now })) return;
  try {
    const res = await fetch('/api/updates/latest');
    if (!res.ok) return;
    const body = (await res.json()) as { latest?: unknown };
    const learnt = Date.now();
    writeLatest({ id: typeof body.latest === 'string' ? body.latest : null, at: learnt, tried: learnt });
  } catch {
    // Offline or failed: the reservation above enforces the backoff.
  }
}

let inflight: Promise<void> | null = null;

/** Refresh the newest known release when due; one request per browser, not per tab. */
export function refreshLatestRelease(): Promise<void> {
  const locks = lockManager();
  if (!locks || !supported() || !checkDue(Date.now())) return Promise.resolve();
  // Only a check holds this lock, so a busy lock means another tab is already
  // checking: don't wait, don't duplicate.
  inflight ??= locks
    .request(LATEST_LOCK, { ifAvailable: true }, async (lock) => {
      if (lock) await checkNow();
    })
    .catch(() => {})
    .finally(() => {
      inflight = null;
    });
  return inflight;
}
