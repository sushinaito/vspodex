'use client';

import type { ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { isConsoleRoute } from '@/components/console/routes';

/**
 * Right-side header cluster: the watch-page toolbar slot, the theme toggle on
 * Console routes, and the resolved user slot on non-Console routes (theme +
 * login, or account menu).
 *
 * Language lives in the sidebar foot row (and the mobile menu foot), not
 * here: the watch toolbar, especially in multi-view, was too crowded.
 */
export function HeaderActions({
  userSlot,
  consoleThemeToggle,
}: {
  userSlot: ReactNode;
  consoleThemeToggle?: ReactNode;
}) {
  const pathname = usePathname();
  const showAccountCluster = !isConsoleRoute(pathname);

  return (
    <div className="ts-header-actions">
      <div className="ts-header-actions__cluster">
        <div id="watch-toolbar-slot" className="ts-header-watch-slot" />
        {!showAccountCluster && consoleThemeToggle}
        {showAccountCluster && userSlot}
      </div>
    </div>
  );
}
