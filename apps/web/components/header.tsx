import { BRAND_MARK_PATH, SITE_NAME } from '@/lib/brand';
import type { ComponentProps } from 'react';
import Image from 'next/image';
import { GlassBackdrop } from '@/components/glass-backdrop';
import { HoverableLink } from '@/components/hoverable-link';
import { ThemeToggle } from '@/components/theme-toggle';
import { HeaderSearch } from '@/components/header-search';
import { HeaderActions } from '@/components/header-actions';
import { HeaderBackButton } from '@/components/header-back-button';
import { HeaderSectionTitle } from '@/components/header-section-title';
import { HeaderUserSlot } from '@/components/header-user-slot';
import { Icon } from '@/components/console/icon';
import { MusicTabIcon } from '@/components/console/music-tab-icon';
import { type Locale, translate, type TranslationKey } from '@/lib/i18n';

type IconName = ComponentProps<typeof Icon>['name'];

const NAV_ITEMS = [
  { href: '/', labelKey: 'nav.live', icon: 'play' },
  // Same slot as the sidebar — Clips sits directly after Live in both, so the
  // two navs stay in the same order.
  { href: '/clips', labelKey: 'nav.clips', icon: 'scissors' },
  { href: '/music', labelKey: 'nav.music', icon: 'music' },
  { href: '/channels', labelKey: 'nav.channels', icon: 'grid' },
  { href: '/playlist', labelKey: 'nav.playlist', icon: 'list' },
] as const satisfies readonly { href: string; labelKey: TranslationKey; icon: IconName }[];

/**
 * Header chrome renders synchronously and reads nothing per-request, so the
 * pages that mount it stay statically renderable. The auth-dependent right slot
 * (login button / avatar / admin nav) resolves on the client — see
 * components/header-user-slot.tsx for why it cannot be a server component here.
 */
export function Header({ locale }: { locale: Locale }) {
  return (
    <header className="ts-header ts-glass">
      <GlassBackdrop blur={8} strength={24} />
      <div className="ts-header-inner">
        <div className="ts-header-brand-lane flex items-center">
          {/* Mobile-only. The brand mark is Home; iOS has no in-app back. */}
          <HeaderBackButton />
          {/* prefetch={false} on every header link: this chrome mounts on
              every route alongside AutoRefresh, whose router.refresh()
              purges the client router cache each tick and re-arms viewport
              prefetch — without the opt-out each visible link SSR-renders
              its force-dynamic/no-store target once per tick per open tab.
              HoverableLink warms the target on hover/focus intent instead. */}
          <HoverableLink href="/" prefetch={false} className="ts-brand" aria-label={translate(locale, 'app.homeAria')}>
            <Image
              src={BRAND_MARK_PATH}
              unoptimized
              alt=""
              width={28}
              height={28}
              priority
              className="ts-brand__mark"
              aria-hidden
            />
            <span className="ts-brand__word">{SITE_NAME}</span>
          </HoverableLink>
          {/* Mobile-only section label — CSS-hidden at >=768px where the
              breadcrumb + nav already orient the user. */}
          <HeaderSectionTitle />
          <nav className="ts-nav" aria-label={translate(locale, 'nav.primaryNavigation')}>
            {NAV_ITEMS.map((item) => {
              const label = translate(locale, item.labelKey);
              return (
                <HoverableLink
                  key={item.href}
                  href={item.href}
                  prefetch={false}
                  className="ts-nav-link ts-nav-link--icon"
                  data-icon={item.icon}
                  aria-label={label}
                  title={label}
                >
                  {item.icon === 'music' ? (
                    <MusicTabIcon iconName={item.icon} iconSize={18} />
                  ) : (
                    <Icon name={item.icon} size={18} />
                  )}
                </HoverableLink>
              );
            })}
          </nav>
        </div>
        {/* Search + actions share a single lane so on Console pages we can
            mirror the shell's main column (max-width + right padding) and
            anchor the actions to the main content's right edge instead of
            the viewport edge. On legacy/non-console pages this lane just
            grows to fill remaining flex space, preserving prior layout. */}
        <div className="ts-header-main-lane">
          <HeaderSearch />
          {/* Right-side cluster: the watch layout switch (portalled into
              `#watch-toolbar-slot` by `<WatchQuickActions>`), then theme +
              login when signed out or the account menu when signed in. */}
          <HeaderActions
            consoleThemeToggle={<ThemeToggle />}
            userSlot={
              <HeaderUserSlot themeToggle={<ThemeToggle />} />
            }
          />
        </div>
      </div>
    </header>
  );
}


