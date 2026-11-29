'use client';

import { BRAND_MARK_PATH, SITE_NAME } from '@/lib/brand';
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import Image from 'next/image';
import { usePathname } from 'next/navigation';
import { GlassBackdrop } from '@/components/glass-backdrop';
import { HoverableLink } from '@/components/hoverable-link';
import { useI18n } from '@/components/i18n-provider';
import { useFocusTrap } from '@/components/use-focus-trap';
import { Icon } from './icon';
import { MusicTabIcon } from './music-tab-icon';
import { pathToActive, type ConsoleNavKey } from './routes';
import { SidebarAccount } from './sidebar-account';
import { SidebarFeedback } from './sidebar-feedback';
import { SidebarLocale } from './sidebar-locale';
import { SidebarUpdates } from './sidebar-updates';
import { NAV_GROUPS, type NavItem } from './nav-groups';

interface Props {
  /** Optional override; otherwise derived from the current URL. */
  active?: ConsoleNavKey;
}

/**
 * The five routes that get their own slot in the bottom bar, before Menu;
 * everything else lives behind Menu. `channels` keeps a slot so the directory
 * remains a first-class browse destination on mobile, and the news page sits
 * between Music and All channels (owner, 2026-10-09).
 */
const PRIMARY_KEYS: ConsoleNavKey[] = ['home', 'clips', 'music', 'events', 'channels'];

function pickPrimary(): NavItem[] {
  const flat = NAV_GROUPS.flatMap((g) => g.items);
  const byKey = new Map(flat.map((it) => [it.key, it] as const));
  return PRIMARY_KEYS.map((k) => byKey.get(k)).filter((x): x is NavItem => Boolean(x));
}

export function ConsoleMobileNav({ active: activeProp }: Props) {
  const pathname = usePathname() ?? '/';
  const { t } = useI18n();
  const derived = pathToActive(pathname);
  const active = activeProp ?? derived;
  // The sheet is "open" only for the pathname it was opened on. The bar
  // persists across navigations (mounted at the root layout), so a plain
  // boolean would bleed a stale open state into the next page; keying it on
  // the path closes it on route change with no effect involved.
  const [openOnPath, setOpenOnPath] = useState<string | null>(null);
  const open = openOnPath === pathname;
  const close = useCallback(() => setOpenOnPath(null), []);
  const primary = pickPrimary();
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  // Dialog focus contract: focus moves to the close button on open, Tab
  // cycles within the sheet, and focus returns to the Menu button on close.
  const sheetRef = useFocusTrap<HTMLDivElement>(open, { initialFocus: closeBtnRef });

  // Lock the body scroll while the sheet covers the viewport so the page
  // underneath doesn't bleed-scroll behind the overlay on iOS.
  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, [open]);

  // Close on Escape — the sheet behaves like a modal dialog.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, close]);

  // Hide entirely on routes that aren't part of the Console shell (login,
  // watch, admin) so the floating bar doesn't intrude where it doesn't
  // belong. We still mount above (hooks must run unconditionally) and bail
  // here.
  if (!active) return null;

  // The sheet stays mounted so its open/close clip can play in both
  // directions. Closed, the frost and the panel are each clipped to a 0%
  // circle at the trigger; pointer-events: none and aria-hidden keep it inert.
  const toggle = () => setOpenOnPath(open ? null : pathname);

  return (
    <>
      <nav className="ts-mobile-nav ts-glass" aria-label={t('nav.mobileNavigation')}>
        <GlassBackdrop blur={12} strength={22} />
        {primary.map((item) => {
          return (
            // prefetch={false} unconditionally — see the sidebar callsite
            // for the full rationale (AutoRefresh re-arms viewport prefetch
            // every tick; HoverableLink warms on intent instead).
            <HoverableLink
              key={item.key}
              href={item.href}
              prefetch={false}
              className={`ts-mobile-nav__item${active === item.key ? ' is-active' : ''}`}
              aria-current={active === item.key ? 'page' : undefined}
            >
              <span className="ts-mobile-nav__icon">
                {item.key === 'music' ? (
                  <MusicTabIcon iconName={item.icon} iconSize={18} />
                ) : (
                  <Icon name={item.icon} size={18} />
                )}
              </span>
              <span className="ts-mobile-nav__label">{t(item.barLabelKey ?? item.labelKey)}</span>
            </HoverableLink>
          );
        })}
        <button
          type="button"
          className={`ts-mobile-nav__item ts-mobile-nav__item--menu${
            open || (active && !PRIMARY_KEYS.includes(active)) ? ' is-active' : ''
          }`}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls="ts-mobile-menu-sheet"
          onClick={toggle}
        >
          <span className="ts-mobile-nav__icon">
            <Icon name="menu" size={18} />
          </span>
          <span className="ts-mobile-nav__label">{t('nav.menu')}</span>
        </button>
      </nav>

      <div
        id="ts-mobile-menu-sheet"
        ref={sheetRef}
        className={`ts-mobile-menu-sheet${open ? ' is-open' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={t('nav.allNavigation')}
        aria-hidden={!open}
        // The sheet stays in the DOM while closed so its transition can play
        // out. `inert` takes the whole subtree — including the account block,
        // which has no tabIndex of its own — out of the focus order, matching
        // the `pointer-events: none` the closed sheet already carries.
        inert={!open}
      >
        {/* Empty on purpose. The blur lives here, not on the sheet: iOS
            composites backdrop-filter with the element's own descendants, so
            a blur on the sheet eats the menu when the clip animation is
            interrupted by a second tap. */}
        <div className="ts-mobile-menu-sheet__frost" aria-hidden="true" />
        <div className="ts-mobile-menu-sheet__panel">
          <div className="ts-mobile-menu-sheet__bar">
            <Link
              href="/"
              // The closed sheet is clipped, not display:none, so this brand
              // link viewport-prefetches `/` every AutoRefresh tick without
              // the opt-out — same trap as the nav items below.
              prefetch={false}
              className="ts-mobile-menu-sheet__brand"
              aria-label={t('app.homeAria')}
              onClick={close}
              tabIndex={open ? 0 : -1}
            >
              <Image
                src={BRAND_MARK_PATH}
                unoptimized
                alt=""
                width={24}
                height={24}
                className="ts-mobile-menu-sheet__brand-mark"
                aria-hidden
              />
              <span className="ts-mobile-menu-sheet__brand-word">{SITE_NAME}</span>
            </Link>
            <button
              ref={closeBtnRef}
              type="button"
              className="ts-mobile-menu-sheet__close"
              aria-label={t('nav.closeMenu')}
              onClick={close}
              tabIndex={open ? 0 : -1}
            >
              <Icon name="x" size={20} />
            </button>
          </div>
          <div className="ts-mobile-menu-sheet__body">
            {NAV_GROUPS.map((group) => (
              <div key={group.labelKey} className="ts-mobile-menu-sheet__group">
                <div className="ts-mobile-menu-sheet__label">{t(group.labelKey)}</div>
                {group.items.map((item) => {
                  return (
                    <HoverableLink
                      key={item.key}
                      href={item.href}
                      // The closed sheet is clipped, not display:none, and
                      // clip-path doesn't stop IntersectionObserver — these
                      // links viewport-prefetch even while the sheet is shut.
                      prefetch={false}
                      className={`ts-mobile-menu-sheet__item${active === item.key ? ' is-active' : ''}`}
                      aria-current={active === item.key ? 'page' : undefined}
                      onClick={close}
                      tabIndex={open ? 0 : -1}
                    >
                      {item.key === 'music' ? (
                        <MusicTabIcon iconName={item.icon} iconSize={16} />
                      ) : (
                        <Icon name={item.icon} size={16} />
                      )}
                      <span>{t(item.labelKey)}</span>
                      {item.beta && <small className="ts-cs-nav-beta">{t('subtitles.beta')}</small>}
                    </HoverableLink>
                  );
                })}
              </div>
            ))}
          </div>
          {/* Below 900px the desktop rail is display:none, so this is the
              only place sign-out is reachable on a Console route. A sibling of
              the scrolling body, not a child: pinned above the floating bottom
              bar while the nav list scrolls independently above it. */}
          <div className="ts-mobile-menu-sheet__foot">
            <div className="ts-cs-foot-actions ts-cs-foot-actions--sheet">
              <SidebarFeedback variant="sheet" />
              <SidebarUpdates variant="sheet" />
              <SidebarLocale variant="sheet" />
            </div>
            <SidebarAccount variant="sheet" />
          </div>
        </div>
      </div>
    </>
  );
}
