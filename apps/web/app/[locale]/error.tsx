'use client';

import { RouteErrorBoundary, type RouteErrorBoundaryProps } from '@/components/route-error-boundary';

// Route-segment error boundary for the public half of the site. Next renders
// this in place of `children` when any nested Server/Client Component throws
// during render; the chrome stays mounted and `reset()` re-attempts the
// segment. UI lives in the shared component so `app/(account)/error.tsx`
// renders the identical screen.
export default function ErrorBoundary(props: RouteErrorBoundaryProps) {
  return <RouteErrorBoundary {...props} />;
}
