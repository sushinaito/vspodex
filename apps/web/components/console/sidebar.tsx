'use client';

import { usePathname } from 'next/navigation';
import { HoverableLink } from '@/components/hoverable-link';
import { useEffect, useRef } from 'react';
import { useI18n } from '@/components/i18n-provider';
import { Icon } from './icon';
import { MusicTabIcon } from './music-tab-icon';
import { NAV_GROUPS } from './nav-groups';
import { pathToActive, type ConsoleNavKey } from './routes';
import { SidebarAccount } from './sidebar-account';
import { SidebarFeedback } from './sidebar-feedback';
import { SidebarLocale } from './sidebar-locale';
import { SidebarUpdates } from './sidebar-updates';

export { NAV_GROUPS, type NavItem } from './nav-groups';

interface Props {
  /** Optional override; otherwise derived from the current URL. */
  active?: ConsoleNavKey;
}

export function ConsoleSidebar({ active: activeProp }: Props) {
  const pathname = usePathname() ?? '/';
  const { t } = useI18n();
  const active = activeProp ?? pathToActive(pathname);
  const footRef = useRef<HTMLDivElement | null>(null);

  // Measure and sync the sidebar foot position so the docked floating BGM player
  // stays pixel-perfect aligned with the account button on any viewport size,
  // zoom level, or ultrawide screen layout.
  useEffect(() => {
    if (!active) return;
    const el = footRef.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      document.documentElement.style.setProperty('--ts-sidebar-left', `${rect.left}px`);
      document.documentElement.style.setProperty('--ts-sidebar-width', `${rect.width}px`);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    window.addEventListener('resize', update, { passive: true });
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', update);
      document.documentElement.style.removeProperty('--ts-sidebar-left');
      document.documentElement.style.removeProperty('--ts-sidebar-width');
    };
  }, [active]);

  // Hide on routes that aren't part of the Console shell so the persistent
  // root-layout sidebar doesn't intrude on /login, /watch, /admin, etc.
  if (!active) return null;
  return (
    <aside className="ts-cs-sidebar" aria-label={t('nav.sidebarNavigation')}>
      {/* Nav scrolls on its own so the account row below it stays pinned to
          the rail's floor instead of scrolling away with the list. */}
      <div className="ts-cs-sidebar__nav">
        {NAV_GROUPS.map((group) => (
          <div key={group.labelKey} className="ts-cs-sidebar__group">
            <div className="ts-cs-sidebar__label">{t(group.labelKey)}</div>
            {group.items.map((item) => {
              return (
                // prefetch={false} unconditionally, for every nav surface:
                // AutoRefresh's router.refresh() purges the client router
                // cache each tick, so viewport prefetch re-arms per tick —
                // one serverless render per visible link per tick for any
                // route the CDN can't serve. Personal routes are `no-store`
                // forever, /clips and /music are `force-dynamic` forever
                // (independent of TEMP-UNCACHE/a1a9ab0), and the rest are
                // force-dynamic until the a1a9ab0 revert. HoverableLink
                // warms the destination on hover/focus intent instead, so
                // clicks stay fast without the per-tick fan-out — nothing
                // here needs to change when a1a9ab0 is reverted.
                <HoverableLink
                  key={item.key}
                  href={item.href}
                  prefetch={false}
                  className={`ts-cs-sidebar__item${active === item.key ? ' is-active' : ''}`}
                  aria-current={active === item.key ? 'page' : undefined}
                  data-icon={item.icon}
                >
                  {item.key === 'music' ? (
                    <MusicTabIcon iconName={item.icon} iconSize={13} />
                  ) : (
                    <Icon name={item.icon} size={13} />
                  )}
                  <span>{t(item.labelKey)}</span>
                  {item.beta && <small className="ts-cs-nav-beta">{t('subtitles.beta')}</small>}
                </HoverableLink>
              );
            })}
          </div>
        ))}
      </div>
      <div ref={footRef} className="ts-cs-sidebar__foot">
        <div className="ts-cs-foot-actions">
          <SidebarFeedback />
          <SidebarUpdates />
          <SidebarLocale />
        </div>
        <SidebarAccount />
      </div>
    </aside>
  );
}
