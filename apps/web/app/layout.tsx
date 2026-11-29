import type { Metadata, Viewport } from 'next';
import { Plus_Jakarta_Sans, Noto_Sans_TC } from 'next/font/google';
import { Analytics } from '@vercel/analytics/next';
import { SpeedInsights } from '@vercel/speed-insights/next';
import { PersistentChrome } from '@/components/persistent-chrome';
import { ServiceWorkerRegister } from '@/components/sw-register';
import { ThemeScript } from '@/components/theme-script';
import { DEFAULT_LOCALE, localeToHtmlLang } from '@/lib/i18n';
import { getSiteUrl } from '@/lib/site-meta';
import { SITE_NAME, BRAND_ICON_PATH, BRAND_APPLE_ICON_PATH, DEFAULT_ACCENT } from '@/lib/brand';
import './globals.css';
import 'slot-text/style.css';

/**
 * Root layout — deliberately free of every request-time read.
 *
 * A root layout wraps every route in the app, so a single `cookies()` /
 * `headers()` / `getSession()` call here forces the whole site to render
 * dynamically. That is exactly what used to happen: this file resolved the
 * locale, the session and the theme cookies, so Next stamped
 * `cache-control: no-store` on every page and the Vercel CDN cached nothing.
 * Measured 2026-08-21, before the change: `/`, `/watch/*` and `/channels` all
 * returned `x-vercel-cache: MISS` on every request, meaning every visitor cost
 * a function invocation plus a trip toward a 60-connection database.
 *
 * Everything that needs per-request state now lives one level down:
 *   - locale + chrome  -> `components/app-chrome.tsx`, mounted by
 *                         `app/[locale]/layout.tsx` (static) and
 *                         `app/(account)/layout.tsx` (dynamic).
 *   - theme + accent   -> `components/theme-script.tsx`, applied from cookies
 *                         before first paint.
 *   - session          -> resolved on the client, because a `<Suspense>`
 *                         boundary is NOT a prerender boundary without Cache
 *                         Components; a `getSession()` inside one still makes
 *                         the whole route dynamic. See
 *                         `components/auth/viewer-provider.tsx`.
 *
 * Keep it that way. Adding any dynamic API to this file silently un-caches the
 * entire site, and nothing fails loudly when it happens — the only symptom is
 * a `no-store` response header. See `scripts/loadtest/README.md`.
 */

const jakarta = Plus_Jakarta_Sans({
  subsets: ['latin'],
  display: 'swap',
  weight: ['400', '500', '600', '700'],
  variable: '--font-sans',
});

const notoTc = Noto_Sans_TC({
  subsets: ['latin'],
  display: 'swap',
  weight: ['400', '500', '700'],
  variable: '--font-cjk',
});

/**
 * Only the metadata every route shares. Titles, descriptions and OG images stay
 * per-route.
 *
 * `metadataBase` lives here rather than in a child layout because relative
 * OG/Twitter image URLs need it everywhere — including the framework-generated
 * `/_not-found`, which renders directly under this layout and inherits nothing
 * else. Splitting the chrome moved the old root `generateMetadata` into
 * `app/[locale]/layout.tsx` and left those routes resolving image URLs against
 * localhost.
 *
 * `getSiteUrl()` reads only `process.env`, which is not a dynamic API — this
 * does not re-introduce the per-request read that un-cached the site.
 */
export const metadata: Metadata = {
  metadataBase: new URL(getSiteUrl()),
  applicationName: SITE_NAME,
  // Search Console checks this on the redirected homepage to verify the
  // legacy tsubaki-sable.vercel.app property for its Change of Address.
  // Public ownership token; retain it after the move to preserve verification.
  verification: { google: 'wvD-ObROTK-_fBT3aqngRDfZEFrWAFJa8SDZTwhTYaM' },
  icons: {
    icon: [{ url: BRAND_ICON_PATH, sizes: '32x32', type: 'image/png' }],
    shortcut: [BRAND_ICON_PATH],
    apple: [{ url: BRAND_APPLE_ICON_PATH, sizes: '180x180', type: 'image/png' }],
  },
  // A static file in `public/`, so Workers Static Assets answers it without
  // running the Worker; the old `app/manifest.ts` route cost ~67 ms of CPU per
  // fetch. Next renders this string as-is (no metadataBase), keeping the tag
  // same-origin on staging. app/manifest.test.ts pins the JSON to SITE_NAME and
  // SITE_DESCRIPTION. Its colors are the dark theme default (`--ts-bg`): the OS
  // splash screen reads them before any CSS or theme toggle applies.
  manifest: '/manifest.webmanifest',
};

export const viewport: Viewport = {
  // One unambiguous brand color for browser chrome and rich-link unfurlers.
  themeColor: DEFAULT_ACCENT,
  colorScheme: 'dark light',
  // Without `viewport-fit=cover` the safe-area insets are all 0 and every
  // `env(safe-area-inset-*)` rule in globals.css (bottom bar, floating
  // player, sheet padding) was inert on notched phones.
  viewportFit: 'cover',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    // `lang` is the default here and is corrected to the visitor's locale by
    // ThemeScript before first paint — reading the locale cookie in this render
    // is what un-cached the site. Search engines determine language from the
    // rendered content; assistive tech reads the corrected DOM attribute.
    <html
      lang={localeToHtmlLang(DEFAULT_LOCALE)}
      suppressHydrationWarning
      className={`${jakarta.variable} ${notoTc.variable}`}
    >
      <head>
        <ThemeScript />
        {/* Warm DNS+TCP+TLS to the image CDNs so the LCP thumbnail and avatar
            requests don't pay the connection-setup tax on first paint. */}
        <link rel="preconnect" href="https://i.ytimg.com" />
        <link rel="preconnect" href="https://yt3.ggpht.com" />
        <link rel="preconnect" href="https://yt3.googleusercontent.com" />
        <link rel="preconnect" href="https://static-cdn.jtvnw.net" />
        <link rel="preconnect" href="https://www.youtube.com" />
        <link rel="preconnect" href="https://s.ytimg.com" />
        {/* Start fetching the YT IFrame API script in parallel with hydration
            so resume-after-refresh doesn't block on this round-trip. The
            sidebar BGM player on most pages will use it; on pages without a
            track the cost is one tiny cached script, no behavior change. */}
        <link rel="preload" as="script" href="https://www.youtube.com/iframe_api" />
      </head>
      <body className="ts-body min-h-screen antialiased">
        {/* PersistentChrome is a client component with no request-time reads —
            it does not break this layout's "nothing dynamic here" rule. It
            holds the BGM player + its providers ABOVE the [locale]/(account)
            layout split so music survives navigation across it; see the
            comment in components/persistent-chrome.tsx. */}
        <PersistentChrome>{children}</PersistentChrome>
        {/* Vercel observability. Off Vercel (Cloudflare Workers) the injected
            /_vercel/* scripts 404 — each a Worker-rendered 404 page per view —
            so only render them where Vercel serves those paths. */}
        {process.env.VERCEL ? (
          <>
            <Analytics />
            <SpeedInsights />
          </>
        ) : null}
        <ServiceWorkerRegister />
      </body>
    </html>
  );
}
