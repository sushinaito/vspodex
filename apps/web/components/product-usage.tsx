'use client';
import { useEffect } from 'react';
import { usePathname } from 'next/navigation';
import { useViewer } from './auth/viewer-provider';
import { startUsageCollection, usageRouteExcluded } from '@/lib/usage/client';
export function ProductUsage() {
  const viewer = useViewer();
  const excluded = usageRouteExcluded(usePathname() ?? '');
  useEffect(() => {
    if (!viewer.ready || viewer.startup !== 'ready') return;
    return startUsageCollection(
      viewer.supabaseUserId,
      excluded ||
        viewer.profile?.isAdmin === true ||
        location.hostname === 'localhost' ||
        location.hostname === '127.0.0.1',
    );
  }, [viewer.ready, viewer.startup, viewer.supabaseUserId, viewer.profile?.isAdmin, excluded]);
  return null;
}
