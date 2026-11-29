'use client';

import Link from 'next/link';
import { useEffect } from 'react';
import { useDetachedDomRecover } from '@/components/use-detached-dom-recover';
import { useStaleBundleReload } from '@/components/use-stale-bundle-reload';

// Top-level error boundary. Renders when the root layout itself throws — at
// that point the I18nProvider, header, and surrounding chrome are unavailable,
// so this component owns its own <html>/<body> and uses inline tokens. Copy is
// English-only by design; localized strings depend on machinery this boundary
// can't assume is alive. Hex fallbacks mirror the dark-theme defaults so the
// shell still paints if globals.css failed to load.
//
// This boundary is also where version skew lands: AppChrome lives in the
// [locale] LAYOUT, and a layout's errors skip that segment's error.tsx and
// bubble here — so a stale tab whose navigation imports a rotated-away chunk
// gets this full-page fatal screen, with a "Try again" that can only re-fail.
// useStaleBundleReload turns that case into one automatic hard reload.
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const reloading = useStaleBundleReload(error);
  const recoveringDom = useDetachedDomRecover(error, reset);

  useEffect(() => {
    if (process.env.NODE_ENV !== 'production') {
      console.error('[global-error.tsx]', error);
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
      <html lang="en" data-theme="dark">
        <body
          style={{
            margin: 0,
            minHeight: '100vh',
            display: 'grid',
            placeItems: 'center',
            background: 'var(--ts-bg, #0a0a0b)',
            color: 'var(--ts-ink-soft, #a1a1aa)',
            fontFamily:
              'var(--font-sans), ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
          }}
        >
          <p style={{ fontSize: '0.95rem' }}>
            {reloading ? 'Updating to the latest version…' : 'Recovering…'}
          </p>
        </body>
      </html>
    );
  }

  return (
    <html lang="en" data-theme="dark">
      <body
        style={{
          margin: 0,
          minHeight: '100vh',
          display: 'grid',
          placeItems: 'center',
          padding: '2rem 1rem',
          background: 'var(--ts-bg, #0a0a0b)',
          color: 'var(--ts-ink, #f4f4f5)',
          fontFamily:
            'var(--font-sans), ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
        }}
      >
        <div style={{ maxWidth: '32rem', width: '100%', textAlign: 'center' }}>
          <h1
            style={{
              margin: '0 0 0.75rem',
              fontSize: '1.5rem',
              fontWeight: 600,
              letterSpacing: '-0.01em',
            }}
          >
            Something went wrong
          </h1>
          <p
            style={{
              margin: '0 0 1.5rem',
              fontSize: '0.95rem',
              lineHeight: 1.55,
              color: 'var(--ts-ink-soft, #a1a1aa)',
            }}
          >
            The app hit a fatal error and could not recover. Try reloading the page.
          </p>
          {error.digest ? (
            <p
              style={{
                margin: '0 0 1.5rem',
                fontSize: '0.78rem',
                color: 'var(--ts-ink-mute, #71717a)',
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, monospace',
              }}
            >
              <code>{error.digest}</code>
            </p>
          ) : null}
          <div
            style={{
              display: 'inline-flex',
              gap: '0.5rem',
              flexWrap: 'wrap',
              justifyContent: 'center',
            }}
          >
            <button
              type="button"
              onClick={reset}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                padding: '0.5rem 1rem',
                fontWeight: 600,
                fontSize: '0.9rem',
                color: '#ffffff',
                background: 'var(--ts-accent, #b59ae8)',
                border: '1px solid var(--ts-accent, #b59ae8)',
                borderRadius: '8px',
                cursor: 'pointer',
              }}
            >
              Try again
            </button>
            <Link
              href="/"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                padding: '0.5rem 1rem',
                fontWeight: 500,
                fontSize: '0.88rem',
                color: 'var(--ts-ink-soft, #a1a1aa)',
                background: 'transparent',
                border: '1px solid var(--ts-line-strong, rgba(255,255,255,0.18))',
                borderRadius: '8px',
                textDecoration: 'none',
              }}
            >
              Back to home
            </Link>
          </div>
        </div>
      </body>
    </html>
  );
}
