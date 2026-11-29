'use client';

import Link from 'next/link';
import { useEffect } from 'react';
import { useI18n } from '@/components/i18n-provider';
import { useDetachedDomRecover } from '@/components/use-detached-dom-recover';
import { useStaleBundleReload } from '@/components/use-stale-bundle-reload';

export interface RouteErrorBoundaryProps {
  error: Error & { digest?: string };
  reset: () => void;
}

/**
 * Route-segment error UI shared by `app/[locale]/error.tsx` and
 * `app/(account)/error.tsx`. Next renders it in place of `children` when a
 * nested Server/Client Component throws during render: the surrounding
 * <html>/<body>, header, sidebar and footer all stay mounted — only the main
 * content area swaps to this — and `reset()` re-attempts the segment render.
 * Both segments mount AppChrome, so `useI18n()` resolves the real locale here.
 */
export function RouteErrorBoundary({ error, reset }: RouteErrorBoundaryProps) {
  const { t } = useI18n();
  // Stale-bundle errors (post-deploy tab importing dead chunk URLs) are not
  // recoverable by `reset()` — only a hard reload helps, so do it once.
  const reloading = useStaleBundleReload(error);
  const recoveringDom = useDetachedDomRecover(error, reset);

  useEffect(() => {
    if (process.env.NODE_ENV !== 'production') {
      console.error('[error.tsx]', error);
    }
    // Report the fatal. Without this the boundary renders and the crash is
    // gone: production has no console to read, and a client-side throw never
    // reaches Vercel's runtime logs. Stale-bundle and RSC `Connection closed.`
    // errors are dropped in instrumentation-client.ts rather than here, so
    // this stays a plain capture and the filtering lives in one place.
    void import('@sentry/nextjs').then((Sentry) => Sentry.captureException(error)).catch(() => {});
  }, [error]);

  if (reloading || recoveringDom) {
    return (
      <div className="ts-error-boundary" aria-busy="true">
        <p className="ts-error-boundary__body">{t('common.loading')}</p>
      </div>
    );
  }

  return (
    <div className="ts-error-boundary">
      <div className="ts-error-boundary__card">
        <h1 className="ts-error-boundary__title">{t('errorBoundary.title')}</h1>
        <p className="ts-error-boundary__body">{t('errorBoundary.body')}</p>
        {error.digest ? (
          <p className="ts-error-boundary__digest">
            <code>{error.digest}</code>
          </p>
        ) : null}
        <div className="ts-error-boundary__actions">
          <button type="button" onClick={reset} className="ts-button-primary">
            {t('errorBoundary.tryAgain')}
          </button>
          <Link href="/" className="ts-button-ghost">
            {t('errorBoundary.home')}
          </Link>
        </div>
      </div>
    </div>
  );
}
