import { toPublicPathname } from '@/lib/public-path';

export function isMusicPlaybackRoute(pathname: string | null | undefined): boolean {
  // Locale-stripped: during a prerender `usePathname()` reports `/en/music`,
  // in the browser `/music`. See lib/public-path.ts.
  const path = toPublicPathname(pathname);
  return path === '/music' || path.startsWith('/music/');
}

/** These pages expose transport controls, so a paused iframe can be readied. */
export function isMusicControlRoute(pathname: string | null | undefined): boolean {
  return isMusicPlaybackRoute(pathname) || toPublicPathname(pathname) === '/playlist';
}
