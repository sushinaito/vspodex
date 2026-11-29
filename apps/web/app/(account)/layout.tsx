import type { Metadata } from 'next';
import { AppChrome } from '@/components/app-chrome';
import { getRequestLocale } from '@/lib/i18n-server';
import { SITE_NAME } from '@/lib/site-meta';

/**
 * Layout for the per-user half of the site — settings, favorites, history,
 * notes, playlists, profile, admin.
 *
 * `(account)` is a route group, so it contributes nothing to the URL: these
 * pages live at exactly the paths they always did. The group exists only to
 * give them a chrome layout that is allowed to be dynamic, now that the root
 * layout is not.
 *
 * Resolving the locale from cookies here forces every route beneath this file
 * to render per-request. That is intended and correct — none of these pages
 * may ever be shared between visitors from a CDN. The public half gets its
 * locale from a route segment instead; see `app/[locale]/layout.tsx`.
 */
/**
 * Same title template as `app/[locale]/layout.tsx`. Without it a page's
 * `title` here rendered bare, and pages with none (login, favorites, history,
 * notes, admin) shipped an empty <title> — the tab just showed the URL.
 */
export const metadata: Metadata = {
  title: {
    default: SITE_NAME,
    template: `%s ｜ ${SITE_NAME}`,
  },
};

export default async function AccountLayout({ children }: { children: React.ReactNode }) {
  const locale = await getRequestLocale();
  return <AppChrome locale={locale}>{children}</AppChrome>;
}
