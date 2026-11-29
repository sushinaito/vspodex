'use client';

import { useEffect } from 'react';
import { trackHeaderHistory } from '@/lib/header-back';

import { I18nProvider } from '@/components/i18n-provider';
import { MusicPlayerSlot } from '@/components/music-player-slot';
import { MusicPlaylistProvider } from '@/components/music-playlist-provider';
import { ViewerProvider } from '@/components/auth/viewer-provider';
import { ThemeProvider } from '@/components/theme-provider';
import { ProductUsage } from '@/components/product-usage';
import { useCookieLocale } from '@/components/use-cookie-locale';

/**
 * The chrome that must survive EVERY client-side navigation — mounted once by
 * the root layout, above the `app/[locale]/` ↔ `app/(account)/` split.
 *
 * Why it exists: `AppChrome` is mounted separately by each of those two
 * layouts, and Next keys layout subtrees by segment — so navigating between
 * the public half (/music, /channels, …) and the account half (/playlist,
 * /favorites, …) unmounts one AppChrome tree and mounts a fresh one. Anything
 * stateful living inside AppChrome dies at that boundary. The observed bug:
 * BGM playing on /music stopped dead on the sidebar's Playlist tab, because
 * the music player's YouTube iframe was destroyed with the old tree and the
 * remounted panel deliberately starts paused (browser autoplay policy).
 *
 * So the pieces the player needs live here instead, where React never
 * remounts them:
 *
 *   ViewerProvider        — client-only auth state (cookie read, no server
 *                           round-trip). Also consumed by chrome-level UI
 *                           (header account, favorites), which now shares the
 *                           one instance instead of refetching per boundary
 *                           crossing.
 *   ThemeProvider         — one System-theme listener independent of popup
 *                           visibility and route/auth transitions.
 *   MusicPlaylistProvider — the queue/current-track state driving playback.
 *   MusicPlayerSlot       — the sidebar BGM player and its iframe.
 *
 * This file is a client component with no request-time reads, so it does NOT
 * re-introduce the dynamic-rendering problem the root layout's "keep it pure"
 * comment warns about — the server renders it as an inert shell.
 *
 * Locale: the root layout cannot resolve the request locale (reading the
 * cookie server-side is what used to un-cache the whole site), so the player's
 * labels use the same `ts-locale` cookie ThemeScript already reads client-side
 * to fix `<html lang>`. The I18nProvider here scopes that client-detected
 * locale to the player and the playlist provider only in practice — AppChrome
 * mounts its own I18nProvider with the SSR-accurate locale right below, which
 * shadows this one for every page surface. The hydration render uses
 * DEFAULT_LOCALE (matching SSR, so no hydration mismatch); the cookie value
 * lands on the first post-hydration render, before the player panel becomes
 * visible. The same read serves the root 404 — see lib/i18n-cookie.ts.
 */

export function PersistentChrome({ children }: { children: React.ReactNode }) {
  const locale = useCookieLocale();
  useEffect(() => trackHeaderHistory(), []);

  return (
    <ThemeProvider>
      <ViewerProvider>
        <ProductUsage />
        <I18nProvider locale={locale}>
          <MusicPlaylistProvider>
            <MusicPlayerSlot />
            {children}
          </MusicPlaylistProvider>
        </I18nProvider>
      </ViewerProvider>
    </ThemeProvider>
  );
}
