import { LOCALES } from '@/lib/i18n';

const LOCALE_SEGMENTS: readonly string[] = LOCALES;

/**
 * The path as the visitor sees it, with any internal locale segment removed.
 *
 * Every client component that branches on `usePathname()` must run it through
 * this first. Public routes live under `app/[locale]/`, and `middleware.ts`
 * rewrites `/channels` to `/en/channels` — so `usePathname()` reports the
 * REWRITTEN path while the page is being rendered on the server, and the
 * PUBLIC path once it is running in the browser. Anything matching on the raw
 * value therefore takes a different branch on each side.
 *
 * That is not a theoretical mismatch. It shipped: `ConsoleSidebar` matches on
 * pathname, did not recognise `/en/channel/x`, and so rendered nothing at all
 * server-side while the browser rendered the full rail. Every cached public
 * route served HTML with no primary navigation in it — invisible to non-JS
 * crawlers, popping in after hydration, and throwing React #418, which makes
 * React discard the server HTML and re-render the whole root. The single
 * `pathToActive` gate feeds the sidebar, the mobile bottom bar AND the BGM
 * player, so one unrecognised path silently removes all three.
 *
 * Only a leading segment that is exactly one of the four locales is stripped,
 * so a real route that happens to start with similar text is left alone.
 */
export function toPublicPathname(pathname: string | null | undefined): string {
  if (!pathname) return '';
  const path = pathname.split(/[?#]/, 1)[0] ?? '';
  const match = /^\/([^/]+)(\/.*)?$/.exec(path);
  if (!match) return path;
  const [, first, rest] = match;
  if (!first || !LOCALE_SEGMENTS.includes(first)) return path;
  return rest && rest !== '/' ? rest : '/';
}
