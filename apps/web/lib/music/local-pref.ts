/**
 * Anonymous-user fallback for the music player. Signed-in users persist their
 * BGM preference (track + autoplay + volume + resume position) in
 * `user_music_preference`; anonymous users persist the same shape in
 * localStorage, so the same picker + sidebar player work without auth.
 *
 * The storage key still reads `devMusicPreference` so existing visitors don't
 * lose their pick when the module was renamed from `dev-bypass`.
 */

/** Sentinel UUID passed to `listMusicTracksForPicker` for anonymous users.
 *  No real user has this ID, so the favourites left-join yields no rows
 *  (instead of throwing) and the picker simply lists every approved track
 *  with `isFavoriteChannel: false`. */
export const ANON_MUSIC_PICKER_USER_ID = '00000000-0000-0000-0000-000000000000';

export const LOCAL_MUSIC_PREFERENCE_STORAGE_KEY = 'tsubaki:devMusicPreference:v1';
export const LOCAL_MUSIC_PREFERENCE_EVENT = 'tsubaki:dev-music-preference';

export interface LocalMusicPreference {
  performanceId: string | null;
  autoplayEnabled: boolean;
  volume: number;
  resumePositionSeconds: number;
}

type WritableLocalMusicPreference = Omit<LocalMusicPreference, 'resumePositionSeconds'> & {
  resumePositionSeconds?: number;
};

export function defaultLocalMusicPreference(): LocalMusicPreference {
  return { performanceId: null, autoplayEnabled: false, volume: 60, resumePositionSeconds: 0 };
}

export function readLocalMusicPreference(): LocalMusicPreference {
  if (typeof window === 'undefined') return defaultLocalMusicPreference();
  try {
    const raw = window.localStorage.getItem(LOCAL_MUSIC_PREFERENCE_STORAGE_KEY);
    if (!raw) return defaultLocalMusicPreference();
    const parsed = JSON.parse(raw) as Partial<LocalMusicPreference>;
    return {
      performanceId: typeof parsed.performanceId === 'string' ? parsed.performanceId : null,
      autoplayEnabled: parsed.autoplayEnabled === true,
      volume: clampLocalMusicVolume(parsed.volume),
      resumePositionSeconds: clampLocalResumePosition(parsed.resumePositionSeconds),
    };
  } catch {
    return defaultLocalMusicPreference();
  }
}

export function writeLocalMusicPreference(preference: WritableLocalMusicPreference): void {
  if (typeof window === 'undefined') return;
  const previous = readLocalMusicPreference();
  const sameTrack = previous.performanceId === preference.performanceId;
  const resumePositionSeconds = preference.performanceId
    ? (
        typeof preference.resumePositionSeconds === 'number'
          ? clampLocalResumePosition(preference.resumePositionSeconds)
          : sameTrack
            ? previous.resumePositionSeconds
            : 0
      )
    : 0;
  const next = {
    performanceId: preference.performanceId,
    autoplayEnabled: preference.performanceId ? preference.autoplayEnabled : false,
    volume: clampLocalMusicVolume(preference.volume),
    resumePositionSeconds,
  };
  try {
    if (!next.performanceId) {
      window.localStorage.removeItem(LOCAL_MUSIC_PREFERENCE_STORAGE_KEY);
    } else {
      window.localStorage.setItem(LOCAL_MUSIC_PREFERENCE_STORAGE_KEY, JSON.stringify(next));
    }
  } catch {
    // localStorage may be unavailable in privacy modes; the UI still updates.
  }
  window.dispatchEvent(new CustomEvent<LocalMusicPreference>(LOCAL_MUSIC_PREFERENCE_EVENT, { detail: next }));
}

function clampLocalMusicVolume(value: unknown): number {
  const n = typeof value === 'number' ? value : 60;
  if (!Number.isFinite(n)) return 60;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function clampLocalResumePosition(value: unknown): number {
  const n = typeof value === 'number' ? value : 0;
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(43200, Math.round(n)));
}
