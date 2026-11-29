import { EntryLanguageLinks } from '@/components/entry-language-links';
import { BRAND_MARK_PATH } from '@/lib/brand';
import Image from 'next/image';
import Link from 'next/link';
import { Header } from '@/components/header';
import { CommandPaletteTrigger } from '@/components/command-palette-trigger';
import { KeyboardShortcutsTrigger } from '@/components/keyboard-shortcuts-trigger';
import { I18nProvider } from '@/components/i18n-provider';
import { StreamStatusRefresh } from '@/components/stream-status-refresh';
import { PlaylistProvider } from '@/components/console/queue-provider';
import { PlaylistDock } from '@/components/console/queue-dock';
import { ConsoleMobileNav } from '@/components/console/mobile-nav';
import { ConsoleSidebar } from '@/components/console/sidebar';
import { UiPrefsApplier } from '@/components/ui-prefs-applier';
import { FavoritesProvider } from '@/components/auth/favorites-provider';
import { translate, type Locale } from '@/lib/i18n';

/**
 * Header, sidebar, footer, and the client providers — everything that used to
 * live directly in the root layout.
 *
 * It was moved out because it needs a locale, and resolving a locale needs
 * `cookies()`. A root layout wraps every route in the app, so that one read
 * made the entire site render dynamically and Next stamped `no-store` on every
 * response — the CDN cached nothing at all. Now the root layout is free of
 * request-time reads, and this component is mounted by two nested layouts that
 * each supply the locale their own way:
 *
 *   app/[locale]/layout.tsx   — from `params.locale`, so public routes stay
 *                               statically renderable and CDN-cacheable.
 *   app/(account)/layout.tsx  — from `getRequestLocale()`, which keeps those
 *                               routes dynamic. That is correct for them: they
 *                               are per-user and must never be shared.
 *
 * Both are nested under the same root layout, so client-side navigation still
 * works across the boundary — this deliberately is not a second root layout,
 * which would force a full document reload on every sidebar link.
 *
 * A navigation across that boundary still UNMOUNTS one AppChrome tree and
 * mounts the other (Next keys layout subtrees by segment), so nothing mounted
 * here survives a public↔account route change. State that must persist across
 * every navigation — the BGM music player, its playlist/queue provider, and
 * the viewer auth state — therefore lives in `components/persistent-chrome.tsx`,
 * mounted once by the root layout. Do not move stateful, cross-route chrome
 * back into this file.
 */
export function AppChrome({ locale, children }: { locale: Locale; children: React.ReactNode }) {
  return (
    <>
      <a href="#main" className="ts-skip-link">{translate(locale, 'nav.skipToContent')}</a>
      <I18nProvider locale={locale}>
        <UiPrefsApplier />
        <FavoritesProvider>
          <PlaylistProvider>
            <StreamStatusRefresh />
            <div className="flex min-h-screen flex-col">
              <Header locale={locale} />
              <CommandPaletteTrigger />
              <KeyboardShortcutsTrigger />
              <PlaylistDock />
              {/* Sidebar + main share a horizontal row so the desktop rail
                  persists across navigation — no remount/flicker between
                  Console routes. The sidebar self-scopes via usePathname
                  (returns null on /login, /admin, /watch); on those routes
                  <main> simply takes the full row width. */}
              <div className="ts-app-row">
                <ConsoleSidebar />
                <main id="main" className="ts-app-main">{children}</main>
              </div>
              {/* Mobile bottom bar — same persistence pattern as the
                  sidebar. The sheet's open state survives a Link click. */}
              <ConsoleMobileNav />
              <footer className="ts-footer">
                <div className="ts-footer-inner">
                  <Image
                    src={BRAND_MARK_PATH}
                    unoptimized
                    alt=""
                    width={20}
                    height={20}
                    className="ts-footer-mark"
                    aria-hidden
                  />
                  <span>{translate(locale, 'app.footerDescription')}</span>
                  <span className="ts-footer-divider" aria-hidden>·</span>
                  <span className="ts-footer-source">{translate(locale, 'app.footerSources')}</span>
                  <span className="ts-footer-divider" aria-hidden>·</span>
                  {/* prefetch={false}: the footer is visible on phones and on
                      every sidebar-less page, so these rarely-clicked links
                      each prefetched ~3 RSC segment renders per page view —
                      0.85M Workers CPU-ms in the week to Oct 8. */}
                  <Link href="/terms" prefetch={false} className="ts-footer-source ts-link">
                    {translate(locale, 'app.footerTerms')}
                  </Link>
                  <span className="ts-footer-divider" aria-hidden>·</span>
                  <Link href="/privacy" prefetch={false} className="ts-footer-source ts-link">
                    {translate(locale, 'app.footerPrivacy')}
                  </Link>
                  <span className="ts-footer-divider" aria-hidden>·</span>
                  {/* Plain <a> (not next/link): /feed.xml is a non-HTML XML Route
                      Handler, so it never prefetches and avoids a wasted rsc:1
                      cache-bypass fetch on click. */}
                  <a href="/feed.xml" className="ts-footer-source ts-link">
                    {translate(locale, 'app.footerRss')}
                  </a>
                  <EntryLanguageLinks />
                </div>
              </footer>
            </div>
          </PlaylistProvider>
        </FavoritesProvider>
      </I18nProvider>
    </>
  );
}

