'use client';

import { RouteErrorBoundary, type RouteErrorBoundaryProps } from '@/components/route-error-boundary';

// Error boundary for the account half of the site (favorites, history,
// notes, playlist, settings, login, admin). Before this file existed a render
// throw on any of those routes skipped straight to global-error.tsx — the
// English-only fatal screen with no chrome — because `app/[locale]/error.tsx`
// only covers the public segment. Same UI as that one, via the shared
// component.
export default function ErrorBoundary(props: RouteErrorBoundaryProps) {
  return <RouteErrorBoundary {...props} />;
}
