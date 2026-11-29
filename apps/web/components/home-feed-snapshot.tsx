'use client';

import { useState, type ReactNode } from 'react';

interface Props {
  /** Captured inside the cached feed query, before reading any bucket. */
  snapshotAtMs: number;
  children: ReactNode;
}

/**
 * HTML and router refreshes can arrive from differently aged CDN entries.
 * Keep the newest complete feed seen by this mounted page, including its
 * counts, panels, and empty state. Newer snapshots can still remove streams.
 *
 * The caller keys this boundary by locale and filters so a navigation starts
 * with that feed's snapshot. No browser clock, persistence, or extra request
 * is involved; the server's cached query supplies the ordering marker.
 */
export function HomeFeedSnapshot({ snapshotAtMs, children }: Props) {
  const [accepted, setAccepted] = useState({ snapshotAtMs, children });

  if (snapshotAtMs > accepted.snapshotAtMs) {
    // React restarts this component before committing its children. Updating
    // in an effect would briefly commit stale rows; mutating a ref in render
    // could let an abandoned concurrent render advance the marker.
    setAccepted({ snapshotAtMs, children });
  }

  return accepted.children;
}
