'use client';
import { useEffect, useSyncExternalStore } from 'react';
import { captureUsage, getUsageContext, subscribeUsageContext } from './client';
import type { UsageFeature } from './events';
const serverContext = () => null;
const visibleContext = () => (document.visibilityState === 'visible' ? getUsageContext() : null);
/** Renew the denominator after startup, identity/consent changes and JST midnight. */
export function useUsageExposure(feature: UsageFeature, eligible: boolean) {
  const context = useSyncExternalStore(subscribeUsageContext, visibleContext, serverContext);
  useEffect(() => {
    if (context && eligible) captureUsage(context)(feature, 'exposed');
  }, [context, feature, eligible]);
}
