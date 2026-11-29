import type { TranslationKey } from '@/lib/i18n';

/**
 * One line of context for why the viewer landed on /login, keyed off the
 * `next` the redirecting page supplied. Null for a cold visit, which the
 * generic description already covers.
 */
export function loginHintKeyFor(next: string): TranslationKey | null {
  if (next.startsWith('/favorites')) return 'login.hint.favorites';
  if (next.startsWith('/playlist')) return 'login.hint.playlist';
  if (next.startsWith('/notes')) return 'login.hint.notes';
  if (next.startsWith('/history')) return 'login.hint.history';
  if (next.startsWith('/settings') || next.startsWith('/profile')) return 'login.hint.settings';
  if (next.startsWith('/watch/')) return 'login.hint.watch';
  return null;
}
