'use client';

import { useEffect } from 'react';
import { markReleaseSeen } from '@/lib/release-notes/seen';

/** Records that this browser has seen the newest notes, clearing the rail dot. */
export function MarkUpdatesSeen({ latestId }: { latestId: string | null }) {
  useEffect(() => {
    if (latestId) void markReleaseSeen(latestId);
  }, [latestId]);
  return null;
}
