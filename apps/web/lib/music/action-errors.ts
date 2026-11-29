import type { TranslationKey } from '@/lib/i18n';

/**
 * Failure codes the music server actions return in `ActionResult.error`.
 * The server only reports *what* went wrong; the client turns the code into
 * a sentence in the viewer's language, so no server-side wording (English or
 * developer-facing) ever reaches the page.
 */
export const MUSIC_ACTION_ERROR_KEYS = {
  NOT_SIGNED_IN: 'music.errorSignedOut',
  INVALID_INPUT: 'music.errorInvalid',
  TRACK_UNAVAILABLE: 'music.errorTrackUnavailable',
  UNAVAILABLE: 'music.errorUnavailable',
} as const satisfies Record<string, TranslationKey>;

export type MusicActionErrorCode = keyof typeof MUSIC_ACTION_ERROR_KEYS;

/** Translation key for a music action failure; unknown codes read as "unavailable". */
export function musicActionErrorKey(code: string): TranslationKey {
  return Object.hasOwn(MUSIC_ACTION_ERROR_KEYS, code)
    ? MUSIC_ACTION_ERROR_KEYS[code as MusicActionErrorCode]
    : MUSIC_ACTION_ERROR_KEYS.UNAVAILABLE;
}
