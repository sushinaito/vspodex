'use client';

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useVisibleInterval } from '@/lib/client-query';
import {
  STREAM_STATUS_EVENT,
  STREAM_VIEWERS_EVENT,
  type StreamViewersEventDetail,
  type StreamStatusEventDetail,
} from '@/components/stream-live-state';
import {
  COLLAB_REFRESH_MS,
  COLLAB_MAX_BYTES,
  collabSnapshotSchema,
  type CollabSnapshot,
} from '@/lib/collaborators/refresh';
import { reserveCollabPoll } from '@/lib/collaborators/poll-budget';

const Context = createContext<{
  snapshot: CollabSnapshot | null;
  ended: boolean;
} | null>(null);
export const useCollaboratorRefresh = () => useContext(Context);

/** One polling owner per watch visit. Children remain in place: no RSC
 * refresh, player keys or activation state change when metadata arrives. */
export function CollaboratorRefresh({
  streamId,
  platform,
  videoId,
  initialStatus,
  enabled,
  children,
}: {
  streamId: string;
  platform: 'youtube' | 'twitch';
  videoId: string;
  initialStatus: CollabSnapshot['status'];
  enabled: boolean;
  children: ReactNode;
}) {
  const [revision, setRevision] = useState<string | null>(null);
  const revisionRef = useRef<string | null>(null);
  const [snapshot, setSnapshot] = useState<CollabSnapshot | null>(null);
  const [status, setStatus] = useState(initialStatus);
  const [unavailable, setUnavailable] = useState(false);
  const [terminalRefresh, setTerminalRefresh] = useState(initialStatus === 'ended');
  const state = useRef({ next: 0, failures: 0, body: '', ended: initialStatus === 'ended', terminalPending: initialStatus === 'ended' });
  useEffect(() => {
    // Initial data came with the page; don't immediately repeat those reads.
    state.current.next = Date.now() + COLLAB_REFRESH_MS;
    const onStatus = (event: Event) => {
      const detail = (event as CustomEvent<StreamStatusEventDetail>).detail;
      if (detail?.platform === platform && detail.videoId === videoId)
        {
          if (detail.status === 'ended' && !state.current.ended) {
            state.current.ended = true; state.current.terminalPending = true; setTerminalRefresh(true);
          }
          setStatus(previous => previous === 'ended' ? 'ended' : detail.status);
        }
    };
    window.addEventListener(STREAM_STATUS_EVENT, onStatus);
    return () => window.removeEventListener(STREAM_STATUS_EVENT, onStatus);
  }, [platform, videoId]);

  useEffect(() => {
    if (!enabled) return;
    const changed = (event: Event) => {
      const detail = (event as CustomEvent<StreamViewersEventDetail>).detail;
      const next = detail?.collaboratorRevision;
      if (detail?.platform !== platform || detail.videoId !== videoId ||
          !next || !/^[a-f0-9]{32}$/.test(next) || revisionRef.current === next) return;
      revisionRef.current = next;
      state.current.next = 0;
      setRevision(next);
    };
    window.addEventListener(STREAM_VIEWERS_EVENT, changed);
    return () => window.removeEventListener(STREAM_VIEWERS_EVENT, changed);
  }, [enabled, platform, videoId]);

  // Ended pages get finite reconciliation on entry/return, not a provider poller.
  useEffect(() => {
    if (!enabled || status !== 'ended' || unavailable) return;
    const resume = () => {
      if (document.visibilityState === 'visible' && Date.now() >= state.current.next)
        { state.current.terminalPending = true; setTerminalRefresh(true); }
    };
    window.addEventListener('focus', resume);
    window.addEventListener('pageshow', resume);
    document.addEventListener('visibilitychange', resume);
    return () => {
      window.removeEventListener('focus', resume);
      window.removeEventListener('pageshow', resume);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [enabled, status, unavailable]);
  useVisibleInterval(
    async (signal) => {
      const current = state.current;
      if (Date.now() < current.next || (current.ended && !current.terminalPending)) return;
      const terminal = current.ended;
      let storage: Storage | null = null;
      try {
        storage = window.sessionStorage;
      } catch {
        /* use memory budget */
      }
      if (!reserveCollabPoll(storage)) return;
      current.next = Date.now() + COLLAB_REFRESH_MS;
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal.addEventListener('abort', abort, { once: true });
      const timeout = setTimeout(abort, 8000);
      try {
        const res = await fetch(`/api/streams/${streamId}/collaborators${revision ? `?revision=${revision}` : ''}`, {
          signal: controller.signal,
        });
        if (signal.aborted) return;
        if (res.status === 204) {
          // Rollout disabled: keep the initial/last-good metadata and stop.
          setUnavailable(true);
          return;
        }
        if (res.status === 429) {
          // Quota pressure is temporary. Retry after replenishment rather
          // than erasing good metadata or backing off until tomorrow.
          const seconds = Number(res.headers.get('Retry-After'));
          const delay = Number.isFinite(seconds) && seconds > 0
            ? Math.min(120_000, seconds * 1000)
            : COLLAB_REFRESH_MS;
          current.next = Date.now() + Math.max(COLLAB_REFRESH_MS, delay);
          return;
        }
        if (res.status === 404) {
          // Only a missing/invisible host returns 404, never flag rollback.
          setUnavailable(true);
          setSnapshot({
            streamId,
            status,
            isClassified: true,
            chips: [],
            live: [],
            external: [],
          });
          return;
        }
        if (!res.ok) throw new Error('collaborator refresh unavailable');
        const body = await res.text();
        if (signal.aborted || controller.signal.aborted) return;
        if (new TextEncoder().encode(body).length > COLLAB_MAX_BYTES)
          throw new Error('collaborator payload budget');
        const parsed = collabSnapshotSchema.parse(JSON.parse(body));
        if (parsed.streamId !== streamId)
          throw new Error('collaborator identity mismatch');
        if (body !== current.body) {
          setSnapshot(parsed);
          current.body = body;
        }
        if (parsed.status === 'ended') current.ended = true;
        setStatus(previous => previous === 'ended' ? 'ended' : parsed.status);
        current.failures = 0;
      } catch {
        // A reset/visibility cleanup owns neither the replacement's backoff
        // nor its finite terminal reconciliation. Local timeout is still a failure.
        if (signal.aborted) return;
        // Preserve last good data; a failed refresh never looks like removal.
        current.failures = Math.min(3, current.failures + 1);
        current.next = Date.now() + COLLAB_REFRESH_MS * 2 ** current.failures;
      } finally {
        if (terminal && !signal.aborted) { current.terminalPending = false; setTerminalRefresh(false); }
        clearTimeout(timeout);
        signal.removeEventListener('abort', abort);
      }
    },
    COLLAB_REFRESH_MS,
    {
      enabled: enabled && (status !== 'ended' || terminalRefresh) && !unavailable,
      resetKey: `${streamId}:${revision ?? ''}`,
    },
  );
  const value = useMemo(
    () => (enabled ? { snapshot, ended: status === 'ended' } : null),
    [enabled, snapshot, status],
  );
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
