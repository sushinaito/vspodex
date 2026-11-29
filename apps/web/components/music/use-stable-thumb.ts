'use client';

import { useCallback, useEffect, useMemo, useState, type ReactEventHandler } from 'react';
import { thumbAt } from '@/lib/img';

// Module-level cache of YT performance ids known to lack `maxresdefault.jpg`.
// YouTube returns either a 404 or a 120×90 placeholder when maxres hasn't been
// generated, so the only way to know is to load the image and measure. We
// remember the result for the rest of the session — eliminates the
// maxres-then-mq re-fetch flicker on every subsequent mount of the same track.
const tracksWithoutMaxRes = new Set<string>();

interface StableThumb {
  src: string | null;
  ref: (img: HTMLImageElement | null) => void;
  onLoad: ReactEventHandler<HTMLImageElement>;
  onError: ReactEventHandler<HTMLImageElement>;
}

/**
 * Stable, hi-DPI-friendly YouTube thumbnail source. Tries `maxres` first
 * for crispness; falls back to `mq` (always available, 16:9) on the ~20 % of
 * older performances that never got a maxres pass. Not `hq`: it is 4:3 and
 * letterboxed for 16:9 videos, so the square artwork boxes would show black
 * bars. The `ref` also catches a maxres image that already failed before
 * React attached `onError` / `onLoad` during hydration.
 */
export function useStableThumb(
  trackId: string,
  thumbnailUrl: string | null,
): StableThumb {
  const primary = useMemo(() => thumbAt(thumbnailUrl, 'maxres'), [thumbnailUrl]);
  const fallback = useMemo(() => thumbAt(thumbnailUrl, 'mq'), [thumbnailUrl]);

  // Which track this instance has seen fail its maxres pass. Held per track so
  // a track change starts from maxres again. The first render always uses
  // `primary`, as the server did: the module cache below is filled only in the
  // browser, and reading it during render would hydrate a server-rendered
  // maxres <img> as mq, a mismatch React reports but does not patch.
  const [failedTrackId, setFailedTrackId] = useState<string | null>(null);
  const src = failedTrackId === trackId ? (fallback ?? primary) : primary;

  // After mount (and on a track change), apply what an earlier mount learnt,
  // skipping a wasted maxres attempt.
  useEffect(() => {
    // Deliberately after hydration: render cannot read the browser-only cache.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (fallback && tracksWithoutMaxRes.has(trackId)) setFailedTrackId(trackId);
  }, [trackId, fallback]);

  const toFallback = useCallback(() => {
    if (!fallback) return;
    tracksWithoutMaxRes.add(trackId);
    setFailedTrackId(trackId);
  }, [trackId, fallback]);

  const ref = useCallback(
    (img: HTMLImageElement | null) => {
      if (!img) return;
      // Recover images whose `maxresdefault.jpg` returned 404 or the 120×90
      // placeholder before hydration attached React's onError/onLoad listeners.
      if (img.complete && (img.naturalWidth === 0 || img.naturalWidth < 200)) toFallback();
    },
    [toFallback],
  );

  const onLoad = useCallback<ReactEventHandler<HTMLImageElement>>(
    (event) => {
      const img = event.currentTarget;
      if (img.naturalWidth > 0 && img.naturalWidth < 200) toFallback();
    },
    [toFallback],
  );

  const onError = useCallback<ReactEventHandler<HTMLImageElement>>(() => {
    toFallback();
  }, [toFallback]);

  return { src, ref, onLoad, onError };
}
