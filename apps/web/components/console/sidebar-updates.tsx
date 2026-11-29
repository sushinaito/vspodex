'use client';

import { usePathname } from 'next/navigation';
import { useEffect, useSyncExternalStore } from 'react';
import { HoverableLink } from '@/components/hoverable-link';
import { useI18n } from '@/components/i18n-provider';
import { hasUnseenRelease, refreshLatestRelease, RELEASE_STATE_EVENT } from '@/lib/release-notes/seen';
import { Icon } from './icon';
import { pathToActive } from './routes';

function subscribe(onChange: () => void) {
  // `storage` covers other tabs; the named event covers this one.
  window.addEventListener('storage', onChange);
  window.addEventListener(RELEASE_STATE_EVENT, onChange);
  return () => {
    window.removeEventListener('storage', onChange);
    window.removeEventListener(RELEASE_STATE_EVENT, onChange);
  };
}

/**
 * Compact "Updates" icon beside the feedback button. A dot marks notes this
 * browser has not opened yet; the newest id is learnt from a CDN-cached
 * endpoint at most once per six hours (see lib/release-notes/seen.ts).
 */
export function SidebarUpdates({ variant = 'rail' }: { variant?: 'rail' | 'sheet' }) {
  const { t } = useI18n();
  const active = pathToActive(usePathname()) === 'updates';
  // Server snapshot is `false` so the prerendered rail never shows the dot.
  const unseen = useSyncExternalStore(subscribe, hasUnseenRelease, () => false);
  const label = t('updates.title');

  useEffect(() => {
    void refreshLatestRelease();
  }, []);

  return (
    <HoverableLink
      href="/updates"
      prefetch={false}
      className={`ts-cs-updates ts-cs-updates--${variant}${active ? ' is-active' : ''}`}
      aria-label={unseen ? `${label} · ${t('updates.new')}` : label}
      aria-current={active ? 'page' : undefined}
      title={label}
    >
      <Icon name="megaphone" size={variant === 'sheet' ? 16 : 14} />
      {unseen ? <span className="ts-cs-updates__dot" aria-hidden /> : null}
    </HoverableLink>
  );
}
