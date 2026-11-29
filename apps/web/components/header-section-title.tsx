'use client';

import { usePathname } from 'next/navigation';
import { toPublicPathname } from '@/lib/public-path';
import { useI18n } from '@/components/i18n-provider';
import type { TranslationKey } from '@/lib/i18n';

/**
 * Mobile-only section label shown in the header next to the brand mark.
 *
 * Below 768px the header collapses to logo + search + hamburger and the
 * breadcrumb (X2 hides it on mobile) / page title scroll away, so a user
 * deep in a page loses the "where am I" context. This maps the current
 * top-level route to a short label and renders it as muted text after a
 * hairline dot separator. CSS (`.ts-header-section-title`) hides it at
 * >=768px where the full nav + breadcrumb already provide context.
 *
 * Reuses the existing `nav.*` labels (and `search.title`) — only `nav.watch`
 * (for /watch/*) and `nav.categories` (for /category) were added here;
 * `/streams` (the archive) labels itself `streams.tabPast`, and its live /
 * upcoming tabs reuse `nav.live` / `nav.upcoming`. Renders nothing for unmapped routes (login, admin, etc.)
 * so the header stays clean where there's no sensible label.
 */
export function HeaderSectionTitle() {
  const pathname = usePathname() ?? '/';
  const { t } = useI18n();
  const key = sectionKeyForPath(pathname);
  if (!key) return null;
  return (
    <span className="ts-header-section-title" aria-hidden>
      <span className="ts-header-section-title__dot" aria-hidden>
        ·
      </span>
      <span className="ts-header-section-title__label">{t(key)}</span>
    </span>
  );
}

/**
 * Resolve the top-level route to its label key. Returns null for routes that
 * have no meaningful section label (auth, admin, errors) so the title hides
 * rather than showing a misleading fallback.
 */
function sectionKeyForPath(pathname: string): TranslationKey | null {
  const path = toPublicPathname(pathname).replace(/\/+$/, '') || '/';
  if (path === '/updates') return 'updates.title';
  if (path === '/subtitles') return 'nav.subtitles';
  if (path === '/events') return 'news.title';
  if (path === '/') return 'nav.live';
  if (path === '/clips' || path.startsWith('/clips/')) return 'nav.clips';
  // The unified browse page: each status tab keeps its own short label so the
  // header still says "where am I" without reading the segmented control.
  if (path === '/streams/live') return 'nav.live';
  if (path === '/streams/upcoming') return 'nav.upcoming';
  if (path === '/streams' || path.startsWith('/streams/')) return 'streams.tabPast';
  if (path === '/music' || path.startsWith('/music/')) return 'nav.music';
  if (path === '/songs' || path.startsWith('/songs/')) return 'songs.title';
  if (path === '/channels' || path.startsWith('/channels/')) return 'nav.channels';
  if (path === '/channel' || path.startsWith('/channel/')) return 'nav.channels';
  if (path === '/category' || path.startsWith('/category/')) return 'nav.categories';
  if (path === '/playlist' || path.startsWith('/playlist/')) return 'nav.playlist';
  if (path === '/watch' || path.startsWith('/watch/')) return 'nav.watch';
  if (path === '/favorites' || path.startsWith('/favorites/')) return 'nav.following';
  if (path === '/notes' || path.startsWith('/notes/')) return 'nav.notes';
  if (path === '/settings' || path.startsWith('/settings/')) return 'nav.settings';
  if (path === '/search' || path.startsWith('/search/')) return 'search.title';
  return null;
}
