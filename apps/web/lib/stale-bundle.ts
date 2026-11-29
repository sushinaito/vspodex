/**
 * Version-skew self-healing for stale clients.
 *
 * Vercel serves `/_next/static` assets only from the CURRENT deployment, and
 * Hobby has no skew protection — so after a deploy that rotates client-chunk
 * hashes, every already-open tab holds a route manifest full of dead URLs.
 * Its next SPA navigation lazy-imports a chunk that now 404s, the import
 * rejection is thrown during render, and the error boundary renders — for
 * chrome-level chunks that is `global-error`, a full-page fatal screen whose
 * "Try again" re-attempts the same dead import forever. Measured 2026-08-23:
 * chunk names from the 15:43Z deployment 404 on the alias after the 16:24Z
 * deploy rotated them, and CDN-cached HTML (which persists ACROSS deploys,
 * stale-while-revalidate) can hand the same dead manifest to a fresh visitor
 * once per cached variant.
 *
 * The only real cure for such a client is a hard reload, which fetches
 * current HTML with a current manifest. `isStaleBundleError` recognizes the
 * failed-chunk error family across bundlers/browsers, and `markAutoReload`
 * rations the reload to once per window so a genuine outage (assets down,
 * not skewed) degrades to the normal error UI instead of a reload loop.
 */

// Wordings by engine/bundler: webpack names the error class; Chromium,
// WebKit and Firefox each phrase a failed dynamic `import()` differently;
// the CSS variants cover route-level stylesheet chunks.
const STALE_BUNDLE_PATTERNS = [
  /loading chunk \S+ failed/i,
  /loading css chunk/i,
  /unable to preload css/i,
  /failed to fetch dynamically imported module/i,
  /importing a module script failed/i,
  /error loading dynamically imported module/i,
] as const;

function matchesStaleBundle(error: { name?: unknown; message?: unknown }): boolean {
  if (error.name === 'ChunkLoadError') return true;
  const message = typeof error.message === 'string' ? error.message : '';
  return STALE_BUNDLE_PATTERNS.some((p) => p.test(message));
}

export function isStaleBundleError(error: unknown): boolean {
  // Walk a short `cause` chain — React and Next both re-wrap errors on the
  // way to a boundary, and the chunk failure can sit one level down.
  let current: unknown = error;
  for (let depth = 0; depth < 3 && typeof current === 'object' && current != null; depth++) {
    if (matchesStaleBundle(current as { name?: unknown; message?: unknown })) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export const STALE_BUNDLE_RELOAD_KEY = 'ts:stale-bundle-reloaded-at';
export const STALE_BUNDLE_RELOAD_WINDOW_MS = 60_000;

/**
 * Decide whether an automatic reload is allowed right now, and stamp the
 * attempt if so. One reload per window: if the reload actually healed the
 * client the stamp is never consulted again, and if the error comes straight
 * back (assets genuinely unreachable) the second boundary render falls
 * through to the manual error UI instead of looping.
 *
 * `storage` is injected (sessionStorage in the browser) so the policy is
 * testable; callers own the try/catch around storage that may throw.
 */
export function markAutoReload(
  now: number,
  storage: Pick<Storage, 'getItem' | 'setItem'>,
): boolean {
  const last = Number(storage.getItem(STALE_BUNDLE_RELOAD_KEY) ?? 0);
  if (Number.isFinite(last) && last > 0 && now - last < STALE_BUNDLE_RELOAD_WINDOW_MS) {
    return false;
  }
  storage.setItem(STALE_BUNDLE_RELOAD_KEY, String(now));
  return true;
}
