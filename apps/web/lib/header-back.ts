import { toPublicPathname } from '@/lib/public-path';

const ENTRY_KEY = '__tsHeaderEntry';

/**
 * Destinations already reachable from the mobile bottom bar or the brand
 * mark. Nested pages (watch, clipper profiles, settings, …) are the ones
 * where iOS Safari / standalone PWA users lose the previous page, because
 * the flower logo always goes to `/`.
 */
const ROOT_PATHS = new Set([
  '/',
  '/clips',
  '/music',
  '/channels',
  '/playlist',
  '/streams',
  '/streams/live',
  '/streams/upcoming',
]);

export type HeaderBackAction =
  | { kind: 'back' }
  | { kind: 'replace'; href: string };

export function normalizeHeaderPath(pathname: string | null | undefined): string {
  return toPublicPathname(pathname).replace(/\/+$/, '') || '/';
}

export function showsHeaderBack(pathname: string | null | undefined): boolean {
  return !ROOT_PATHS.has(normalizeHeaderPath(pathname));
}

/**
 * Parent of the current nested route when this tab has no in-app previous
 * page (shared link, refreshed PWA with an empty session). Watch URLs are
 * shared by clips and streams, so the safe parent is live home — same as
 * the brand mark — rather than guessing `/clips`.
 */
export function fallbackHrefForPath(pathname: string | null | undefined): string {
  const path = normalizeHeaderPath(pathname);
  if (path.startsWith('/clips/')) return '/clips';
  if (path.startsWith('/channel/') || path.startsWith('/channels/')) return '/channels';
  if (path.startsWith('/music/') || path === '/songs' || path.startsWith('/songs/')) return '/music';
  if (path.startsWith('/playlist/')) return '/playlist';
  return '/';
}

/** Only entries pushed from this document prove an in-app predecessor. */
function entryAt(state: unknown, href: string): { href: string; hasPrevious: boolean } | null {
  if (!state || typeof state !== 'object') return null;
  const entry = (state as Record<string, unknown>)[ENTRY_KEY];
  if (!entry || typeof entry !== 'object') return null;
  const value = entry as Record<string, unknown>;
  return value.href === href && typeof value.hasPrevious === 'boolean'
    ? { href, hasPrevious: value.hasPrevious }
    : null;
}

export function resolveHeaderBackAction(
  pathname: string,
  state: unknown,
  href: string,
): HeaderBackAction {
  return entryAt(state, href)?.hasPrevious
    ? { kind: 'back' }
    : { kind: 'replace', href: fallbackHrefForPath(pathname) };
}

/**
 * Mount once in PersistentChrome. Mark history entries, not recently rendered
 * paths: reload and popstate retain their own predecessor, while replace never
 * invents one. Full URLs preserve query/hash-only entries. All Next state is
 * passed through unchanged alongside our namespaced marker.
 */
export function trackHeaderHistory(target: Window = window): () => void {
  const { history, location } = target;
  const originalPush = history.pushState;
  const originalReplace = history.replaceState;
  const withEntry = (data: unknown, href: string, hasPrevious: boolean) => ({
    ...(data && typeof data === 'object' ? data : {}),
    [ENTRY_KEY]: { href, hasPrevious },
  });
  let pendingFragment: { from: string; to: string; state: unknown; activation: MouseEvent } | null = null;
  // Native anchors (notably the skip link) bypass pushState and create a null
  // state entry. Remember an actual unmodified anchor activation; never infer
  // a new predecessor from hashchange/popstate alone, which also fire on Back.
  const onClick = (event: MouseEvent) => {
    pendingFragment = null;
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!(anchor instanceof HTMLAnchorElement) || anchor.hasAttribute('download') || (anchor.target && anchor.target !== '_self')) return;
    let destination: URL;
    try { destination = new URL(anchor.href, location.href); } catch { return; }
    if (destination.origin !== location.origin || destination.pathname !== location.pathname || destination.search !== location.search || destination.href === location.href) return;
    if (!entryAt(history.state, location.href)) return;
    const pending = { from: location.href, to: destination.href, state: history.state, activation: event };
    pendingFragment = pending;
    // Inspect cancellation when consuming this activation: trusted clicks can
    // run a microtask checkpoint before later listeners call preventDefault().
  };
  const onHashChange = (event: HashChangeEvent) => {
    const pending = pendingFragment;
    pendingFragment = null;
    if (!pending || pending.activation.defaultPrevented || pending.from !== event.oldURL || pending.to !== event.newURL || location.href !== pending.to || entryAt(history.state, location.href)) return;
    // Restore the same-document Next tree as well as the predecessor marker.
    // State-only repair must bypass wrappers left inside Next's own wrapper
    // after an effect remount; they would reinterpret this null-state entry.
    History.prototype.replaceState.call(history, withEntry(pending.state, location.href, true), '');
  };
  const initial = entryAt(history.state, location.href);
  originalReplace.call(history, withEntry(history.state, location.href, initial?.hasPrevious ?? false), '');

  const push: History['pushState'] = function (data, unused, url) {
    pendingFragment = null;
    const href = new URL(url ?? location.href, location.href).href;
    const knownCurrent = entryAt(history.state, location.href) !== null;
    return originalPush.call(history, withEntry(data, href, knownCurrent), unused, url);
  };
  const replace: History['replaceState'] = function (data, unused, url) {
    pendingFragment = null;
    const href = new URL(url ?? location.href, location.href).href;
    const hasPrevious = entryAt(history.state, location.href)?.hasPrevious ?? false;
    return originalReplace.call(history, withEntry(data, href, hasPrevious), unused, url);
  };
  target.document.addEventListener('click', onClick);
  target.addEventListener('hashchange', onHashChange);
  history.pushState = push;
  history.replaceState = replace;
  return () => {
    target.document.removeEventListener('click', onClick);
    target.removeEventListener('hashchange', onHashChange);
    if (history.pushState === push) history.pushState = originalPush;
    if (history.replaceState === replace) history.replaceState = originalReplace;
  };
}
