'use client';

/**
 * Watch-progress heartbeat. Renders nothing; mounted on the watch page only
 * for signed-in viewers.
 *
 * Reads the primary player's position from the single-publisher registry in
 * `_player-time.ts` — the same source the notes panel uses to stamp "note this
 * moment" — so this component needs no access to the player instance and stays
 * outside the RSC boundary problem entirely.
 *
 * Write path is `POST /api/watch-progress` rather than a Server Action: the
 * final flush fires from `pagehide`, and a Server Action is cancelled along
 * with the document. See the route's header comment.
 */

import { useEffect, useRef } from 'react';
import { getCurrentPlayerTime, getCurrentPlayerDuration } from './_player-time';

/**
 * How often to persist position while playing.
 *
 * 30s is a deliberate floor, not a placeholder. This project has had two
 * Supabase egress incidents, and a heartbeat is the kind of write that looks
 * free per-tick and is not in aggregate. Every tick is a single-row upsert and
 * the teardown flush covers whatever the last interval missed, so a faster
 * cadence would buy at most 30s of lost position for real extra traffic.
 */
const HEARTBEAT_MS = 30_000;

/**
 * Don't record anything until the viewer has actually watched this much. Stops
 * a mis-click, a bounce, or a hover-preview from filling the history page with
 * streams nobody watched.
 */
const MIN_WATCH_SECONDS = 15;

export function WatchProgressReporter({
  streamId,
  isLive,
}: {
  streamId: string;
  /**
   * Live broadcasts record the visit but never a position — there is nothing
   * to resume into. Matches the NULL-position rule in the table.
   */
  isLive: boolean;
}) {
  // Refs, not state: this component must never re-render. A re-render would
  // remount nothing visible but would restart the interval on every parent
  // update.
  const lastSentRef = useRef<number | null>(null);
  const lastWriteAtRef = useRef(0);
  const streamIdRef = useRef(streamId);
  const isLiveRef = useRef(isLive);
  streamIdRef.current = streamId;
  isLiveRef.current = isLive;

  useEffect(() => {
    const startedAt = Date.now();
    // Reset per-stream state so a client-side navigation between two watch
    // pages doesn't inherit the previous one's dwell clock or last position.
    lastSentRef.current = null;
    lastWriteAtRef.current = 0;
    let sentOnce = false;

    const send = (kind: 'tick' | 'visibility' | 'teardown') => {
      const isFlush = kind !== 'tick';
      if (Date.now() - startedAt < MIN_WATCH_SECONDS * 1000) return;

      // The 30s floor applies to visibility flushes too. On a live stream the
      // position is null, which disarms the position-delta dedupe below, so
      // without this every alt-tab was its own upsert — a tab-switching
      // audience during a big broadcast turned "one write plus a teardown
      // stamp" into hundreds of writes per viewer. Teardown flushes stay
      // exempt: they are the last chance to stamp when the viewer left.
      if (kind === 'visibility' && Date.now() - lastWriteAtRef.current < HEARTBEAT_MS) {
        return;
      }

      const position = isLiveRef.current ? null : getCurrentPlayerTime();
      const duration = isLiveRef.current ? null : getCurrentPlayerDuration();

      // An archive with no readable position means the player never completed
      // its handshake, or the embed is dead. Sending null here would overwrite
      // a real stored resume point with nothing — the row would forget where
      // the viewer got to. There is nothing worth recording, so don't.
      if (!isLiveRef.current && position == null) return;

      // A live stream has no position to update, so re-posting every 30s would
      // rewrite an identical row all broadcast long. One write to put it in
      // the history, then only the teardown flush to stamp when they left.
      if (isLiveRef.current && sentOnce && !isFlush) return;

      // Likewise for an archive whose position hasn't moved: the player is
      // paused or backgrounded and the stored row already says so. The first
      // tick always sends — that's what puts the stream in the history.
      if (
        lastSentRef.current != null
        && position != null
        && Math.abs(position - lastSentRef.current) < 1
      ) {
        return;
      }
      lastSentRef.current = position;
      lastWriteAtRef.current = Date.now();
      sentOnce = true;

      const body = JSON.stringify({
        streamId: streamIdRef.current,
        positionSeconds: position,
        durationSeconds: duration,
      });

      try {
        // Teardown goes through sendBeacon, not fetch. A flush fires while the
        // page is being torn down, and a fetch issued there races the browser
        // cancelling the document's requests — one was observed dying as
        // `net::ERR_ABORTED`. sendBeacon hands the request to the browser,
        // which owns delivery independently of the page, which is the whole
        // point of it. `keepalive` is meant to cover this and mostly does,
        // but it is not worth betting the viewer's last position on.
        if (isFlush && typeof navigator !== 'undefined' && navigator.sendBeacon) {
          const blob = new Blob([body], { type: 'application/json' });
          if (navigator.sendBeacon('/api/watch-progress', blob)) return;
          // Queue full or blocked — fall through to fetch rather than lose it.
        }
        void fetch('/api/watch-progress', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
          keepalive: isFlush,
        }).catch(() => {
          // Offline, navigating away, rate-limited — all fine to drop. The
          // next tick or the next visit re-reports.
        });
      } catch {
        // ignore
      }
    };

    const timer = window.setInterval(() => send('tick'), HEARTBEAT_MS);

    // `pagehide` rather than `beforeunload`: it fires for bfcache navigations
    // and on mobile Safari backgrounding, where `beforeunload` does not.
    const onPageHide = () => send('teardown');
    // Tab-switching is the common "I'm done for now" signal that never
    // produces a pagehide, so flush there too (rate-limited, see above).
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') send('visibility');
    };
    window.addEventListener('pagehide', onPageHide);
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      window.clearInterval(timer);
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onVisibility);
      // Client-side navigation away from the watch page: same intent as a
      // teardown flush, and the only chance to capture the final position.
      send('teardown');
    };
  }, [streamId]);

  return null;
}
