/**
 * Client-only UI preferences. These live in localStorage because they're
 * per-device UX choices (a phone might want compact density while a desktop
 * keeps comfortable). The settings page edits them; the root layout reads
 * the visual subset through the <UiPrefsApplier> client component and
 * reflects it on <html data-density> / <html data-hide-viewers> for CSS to
 * act on. Watch-page client components read the rest directly, either at the
 * moment they need a value (`readUiPrefs`) or through the snapshot store below
 * when a change must re-render them (`subscribeUiPrefs`).
 *
 * Motion is not a preference here: the site follows the operating system's
 * `prefers-reduced-motion` setting. An in-app override used to live in this
 * object (`reducedMotion`); stored copies of it are dropped on read.
 */

export const UI_DENSITY_OPTIONS = ['cozy', 'compact', 'comfortable'] as const;
export type UiDensity = (typeof UI_DENSITY_OPTIONS)[number];

/**
 * How a watch-page control starts: `last` keeps whatever the viewer used last
 * time (the remembered state), `on` / `off` apply on every watch page visit.
 */
export const WATCH_DEFAULT_OPTIONS = ['last', 'on', 'off'] as const;
export type WatchDefault = (typeof WATCH_DEFAULT_OPTIONS)[number];

/** `local` = the browser's zone; `jst` = Asia/Tokyo, the zone VSpo announces in. */
export const TIME_ZONE_OPTIONS = ['local', 'jst'] as const;
export type TimeZonePref = (typeof TIME_ZONE_OPTIONS)[number];

export const UI_PREFS_STORAGE_KEY = 'tsubaki:uiPrefs:v2';
export const LEGACY_UI_PREFS_STORAGE_KEY = 'tsubaki:uiPrefs:v1';
export const UI_PREFS_EVENT = 'tsubaki:ui-prefs';

export interface UiPrefs {
  density: UiDensity;
  showMultiViewSuggestion: boolean;
  autoEnterMultiView: boolean;
  /**
   * When the viewer makes another multi-view window the main one, unmute it
   * and mute every other window. Off keeps each window's audio as it was.
   */
  multiViewAudioFollowsMain: boolean;
  /** Reopen a multi-view layout saved in the last 12 hours on arrival. */
  multiViewRestoreLayout: boolean;
  watchTheater: WatchDefault;
  watchChatCollapsed: WatchDefault;
  watchSubtitles: WatchDefault;
  timeZone: TimeZonePref;
  /** Hide live concurrent-viewer numbers everywhere (CSS, <html data-hide-viewers>). */
  hideViewerCounts: boolean;
}

type Normalizer<T> = (value: unknown) => T | undefined;
const oneOf = <T extends string>(options: readonly T[]): Normalizer<T> =>
  (value) => (typeof value === 'string' && (options as readonly string[]).includes(value) ? (value as T) : undefined);
const bool: Normalizer<boolean> = (value) => (typeof value === 'boolean' ? value : undefined);

/** Every field's default and validator. Invalid stored values fall back field by field. */
const FIELDS: { [K in keyof UiPrefs]: [UiPrefs[K], Normalizer<UiPrefs[K]>] } = {
  density: ['cozy', oneOf(UI_DENSITY_OPTIONS)],
  showMultiViewSuggestion: [true, bool],
  autoEnterMultiView: [false, bool],
  multiViewAudioFollowsMain: [false, bool],
  multiViewRestoreLayout: [false, bool],
  watchTheater: ['last', oneOf(WATCH_DEFAULT_OPTIONS)],
  watchChatCollapsed: ['last', oneOf(WATCH_DEFAULT_OPTIONS)],
  watchSubtitles: ['last', oneOf(WATCH_DEFAULT_OPTIONS)],
  timeZone: ['local', oneOf(TIME_ZONE_OPTIONS)],
  hideViewerCounts: [false, bool],
};
const KEYS = Object.keys(FIELDS) as (keyof UiPrefs)[];

/** Valid values from `value`; each missing or invalid field is taken from `fallback`. */
function mergeValid(fallback: UiPrefs, value: Partial<Record<keyof UiPrefs, unknown>>): UiPrefs {
  const out = { ...fallback } as Record<keyof UiPrefs, unknown>;
  for (const key of KEYS) {
    const valid = FIELDS[key][1](value[key]);
    if (valid !== undefined) out[key] = valid;
  }
  return out as unknown as UiPrefs;
}

export function defaultUiPrefs(): UiPrefs {
  return Object.fromEntries(KEYS.map((key) => [key, FIELDS[key][0]])) as unknown as UiPrefs;
}

export function readUiPrefs(): UiPrefs {
  if (typeof window === 'undefined') return defaultUiPrefs();
  try {
    const raw = window.localStorage.getItem(UI_PREFS_STORAGE_KEY);
    if (raw) return normalizeUiPrefs(JSON.parse(raw));

    // v1 also carried an unused landingRoute. Migrate the preference that
    // still affects the UI, add the multi-view defaults, and drop the
    // retired fields rather than carrying dead state indefinitely.
    const legacyRaw = window.localStorage.getItem(LEGACY_UI_PREFS_STORAGE_KEY);
    if (!legacyRaw) return defaultUiPrefs();
    const migrated = normalizeUiPrefs(JSON.parse(legacyRaw));
    persistUiPrefs(migrated);
    return migrated;
  } catch {
    return defaultUiPrefs();
  }
}

export function writeUiPrefs(next: Partial<UiPrefs>): UiPrefs {
  const merged = mergeValid(readUiPrefs(), next);
  if (typeof window === 'undefined') return merged;
  persistUiPrefs(merged);
  snapshot = merged;
  window.dispatchEvent(new CustomEvent<UiPrefs>(UI_PREFS_EVENT, { detail: merged }));
  return merged;
}

function normalizeUiPrefs(value: unknown): UiPrefs {
  return mergeValid(defaultUiPrefs(), value && typeof value === 'object' ? value : {});
}

function persistUiPrefs(prefs: UiPrefs): void {
  try {
    window.localStorage.setItem(UI_PREFS_STORAGE_KEY, JSON.stringify(prefs));
    window.localStorage.removeItem(LEGACY_UI_PREFS_STORAGE_KEY);
  } catch {
    // localStorage may be unavailable in privacy modes; UI still updates.
  }
}

// ── Snapshot store for useSyncExternalStore ─────────────────────────────────
// Components that re-render on a preference change (LocalTime appears dozens
// of times per page) need a stable snapshot: parsed once, replaced only when
// the preferences change in this tab (writeUiPrefs) or another (storage).

let snapshot: UiPrefs | null = null;
let subscribers = 0;
const SERVER_SNAPSHOT = defaultUiPrefs();

export function getUiPrefsSnapshot(): UiPrefs {
  return (snapshot ??= readUiPrefs());
}

/** The server render and hydration use the defaults, so markup matches. */
export function getServerUiPrefsSnapshot(): UiPrefs {
  return SERVER_SNAPSHOT;
}

/** Re-read storage, keeping the current object when nothing changed. */
function refreshSnapshot(): void {
  const fresh = readUiPrefs();
  if (!snapshot || JSON.stringify(fresh) !== JSON.stringify(snapshot)) snapshot = fresh;
}

export function subscribeUiPrefs(onChange: () => void): () => void {
  // Another tab may have written while nothing here listened for `storage`.
  if (subscribers === 0) refreshSnapshot();
  subscribers += 1;
  const onPrefs = () => onChange();
  const onStorage = (event: StorageEvent) => {
    if (event.key !== UI_PREFS_STORAGE_KEY && event.key !== null) return;
    refreshSnapshot();
    onChange();
  };
  window.addEventListener(UI_PREFS_EVENT, onPrefs);
  window.addEventListener('storage', onStorage);
  return () => {
    subscribers -= 1;
    window.removeEventListener(UI_PREFS_EVENT, onPrefs);
    window.removeEventListener('storage', onStorage);
  };
}
