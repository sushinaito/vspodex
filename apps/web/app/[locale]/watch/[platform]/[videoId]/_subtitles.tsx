'use client';

import { getUsageContext, trackUsage } from '@/lib/usage/client';
import { useUsageExposure } from '@/lib/usage/exposure';
import { PlaybackMeasure } from '@/lib/usage/playback';

/**
 * Translated-subtitle rail (JA→zh-Hant) under the player: an archive track,
 * or live lines while a stream is live (the `liveSocket` prop, below).
 *
 * Cue tracks are generated offline by the local Codex backfill script
 * (scripts/subtitle-backfill.mjs) into the `subtitle_track` table; there is
 * no automated worker. Served via /api/subtitles with long CDN caching.
 * When no track exists for the video the component renders nothing, so
 * it's safe to mount on every watch page.
 *
 * Playback tracking uses the same module-level time registry the notes
 * panel reads (`_player-time.ts`), polled at 4Hz; cue lookup is a binary
 * search so the 2500+ cues of a long 雑談 stay cheap.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { parseSubtitleAppearance, subtitleAppearanceStyle } from '@/lib/subtitles/appearance';
import { SubtitleOptions } from './_subtitle-options';
import { fitSubtitleLines } from './_subtitle-fit';
import './subtitle-rail.css';
import { SubtitleAppearanceDialog } from './_subtitle-appearance';
import { acknowledgeAiSubtitleNoticeAction } from '@/lib/actions/subtitles';
import { useI18n } from '@/components/i18n-provider';
import { applyReadingFloor } from '@/lib/subtitles/reading-floor';
import {
  LIVE_GIVE_UP_MS,
  liveDisplayCues,
  liveReconnectDelay,
  liveRetryFor,
  liveStateForClose,
  mergeLiveCue,
  parseLiveCueMessage,
  parseLiveState,
  type LiveCue,
  type LiveFeedState,
} from '@/lib/subtitles/live-cues';
import { getCurrentPlayerTime } from './_player-time';
import { LiveAttentionTracker, type LiveAttention } from '@/lib/subtitles/live-attention';
import { SubtitleNotice } from './_subtitle-notice';
import { SubtitleWorkingIcon } from '@/components/subtitle-working-icon';
import { SubtitleFeedbackDialog } from './_subtitle-feedback';
import {
  clampSubtitleFloatPosition,
  resizeSubtitleFloatPosition,
  type SubtitleFloatPosition,
} from './_subtitle-float';
import { readUiPrefs } from '@/lib/preferences/ui-prefs';

/**
 * Floating mode: the rail can be dragged off its docked slot into a
 * position:fixed translucent panel the viewer places anywhere — including
 * over the player. That placement is the VIEWER's choice, never the default:
 * the rail always starts docked below the player. Dragging uses pointer
 * capture so the gesture keeps tracking across the YouTube iframe, and the
 * panel has a two-axis pointer/keyboard resize grip. Subtitle text size is controlled independently in appearance settings. Position/size persist in localStorage
 * as a global preference.
 *
 * The panel's HEIGHT is initially content-driven and it is anchored by its
 * BOTTOM edge (`top: yb` + `translateY(-100%)`): a long cue that wraps to
 * extra lines grows the panel UPWARD instead of being cropped against a
 * stored height — and since viewers park it near the bottom of the player,
 * upward growth stays on screen. Height is stored only after the viewer
 * explicitly resizes it; that stored height is a minimum, so later cues
 * can still grow instead of being cropped.
 */
type FloatPos = SubtitleFloatPosition;

const FLOAT_KEY = 'ts-watch-subs-float:v2';
const LEGACY_FLOAT_KEY = 'ts-watch-subs-float';

/**
 * Whether the viewer wants the rail on, remembered across watch pages so
 * enabling it isn't a per-video chore. Only consulted once the accuracy
 * notice has been acknowledged — an un-acknowledged viewer always gets the
 * collapsed button, never an auto-opening dialog.
 */
const ON_KEY = 'ts-watch-subs-on';
/**
 * Session-scoped acknowledgement of the accuracy notice. sessionStorage, not
 * localStorage: a viewer without an account re-confirms on their next visit,
 * and permanent suppression is what signing in buys (see _subtitle-notice.tsx).
 */
const ACK_KEY = 'ts-watch-subs-ack';

function readOnPref(): boolean {
  try {
    return window.localStorage.getItem(ON_KEY) === '1';
  } catch {
    return false;
  }
}

function saveOnPref(on: boolean) {
  try {
    window.localStorage.setItem(ON_KEY, on ? '1' : '0');
  } catch {}
}

function readSessionAck(): boolean {
  try {
    return window.sessionStorage.getItem(ACK_KEY) === '1';
  } catch {
    return false;
  }
}

function writeSessionAck() {
  try {
    window.sessionStorage.setItem(ACK_KEY, '1');
  } catch {}
}

function viewportSize() {
  return {
    width: window.innerWidth || document.documentElement.clientWidth,
    height: window.innerHeight || document.documentElement.clientHeight,
  };
}

function clampPos(p: FloatPos, measuredHeight?: number): FloatPos {
  return clampSubtitleFloatPosition(p, viewportSize(), measuredHeight);
}

function sameFloatPos(a: FloatPos, b: FloatPos): boolean {
  return a.x === b.x && a.yb === b.yb && a.w === b.w && a.h === b.h;
}

function loadFloat(): FloatPos | null {
  try {
    const raw =
      window.localStorage.getItem(FLOAT_KEY) ??
      window.localStorage.getItem(LEGACY_FLOAT_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as Partial<FloatPos> & { y?: number };
    if (typeof p.x !== 'number') return null;
    // Migrate the legacy {x, y, w, h} top-anchored shape. Its `h` was the
    // content height of whatever cue was on screen when it was saved and was
    // deliberately never restored (a stored height is what cropped long
    // wrapped cues); only the bottom-anchored shape can carry an explicit
    // height the viewer chose with the resize grip, so `h` survives only
    // alongside `yb`.
    const anchored = typeof p.yb === 'number';
    const yb = anchored ? p.yb! : typeof p.y === 'number' ? p.y + (p.h ?? 64) : null;
    if (yb == null) return null;
    const next = clampPos({
      x: p.x,
      yb,
      w: p.w ?? 480,
      ...(anchored && typeof p.h === 'number' ? { h: p.h } : {}),
    });
    window.localStorage.setItem(FLOAT_KEY, JSON.stringify(next));
    window.localStorage.removeItem(LEGACY_FLOAT_KEY);
    return next;
  } catch {
    return null;
  }
}

function saveFloat(p: FloatPos | null) {
  try {
    if (p) window.localStorage.setItem(FLOAT_KEY, JSON.stringify(p));
    else {
      window.localStorage.removeItem(FLOAT_KEY);
      window.localStorage.removeItem(LEGACY_FLOAT_KEY);
    }
  } catch {}
}

interface Cue {
  /** start, ms */
  s: number;
  /** end, ms */
  e: number;
  /** Raw stored end before the client-only reading-floor extension. */
  rawE?: number;
  ja: string;
  zh: string;
}

interface SubtitleFile {
  videoId: string;
  /**
   * Immutable identity for the exact cached cue payload. Optional only so a
   * pre-deploy CDN response cannot open a report dialog that the server must
   * reject; every response emitted after migration 0054 includes it.
   */
  revision?: string;
  /** BCP 47 tags from subtitle_track (source_lang / target_lang). */
  sourceLang?: string;
  targetLang?: string;
  model?: string;
  cues: Cue[];
}

/**
 * Pipeline state served by /api/subtitles' miss path while the local runner
 * is queued for / working on this stream (subtitle_job_status). 'pending'
 * covers both a fresh queue slot and a stale row (runner asleep) — the API
 * degrades staleness server-side so the client never shows a frozen "45%".
 */
interface SubtitleJob {
  status: 'pending' | 'processing';
  stage: 'queued' | 'downloading' | 'asr' | 'translating';
  pct: number | null;
}

/** Re-fetch cadence while a job is on screen; matches the API's s-maxage so
 * most polls land on the CDN. */
const JOB_POLL_MS = 60_000;

/** The live feed as the rail shows it: the hub's state, or the page's own. */
type LiveUiState = 'idle' | 'connecting' | 'gave-up' | LiveFeedState;

const LIVE_STATUS_KEY = {
  connecting: 'watch.liveSubsConnecting',
  starting: 'watch.liveSubsStarting',
  busy: 'watch.liveSubsBusy',
  unavailable: 'watch.liveSubsUnavailable',
  budget: 'watch.liveSubsBudget',
  ended: 'watch.liveSubsEnded',
  ineligible: 'watch.liveSubsOff',
  off: 'watch.liveSubsOff',
  'gave-up': 'watch.liveSubsGaveUp',
} as const satisfies Record<Exclude<LiveUiState, 'idle' | 'live'>, string>;

/** A refusal the page does not retry by itself; it outranks "paused" on the status line. */
const LIVE_FINAL_STATES: ReadonlySet<LiveUiState> = new Set(['ended', 'budget', 'off', 'ineligible', 'gave-up']);

/** `liveSocket` as an address: a same-origin path becomes ws(s)://<this host>. */
function liveSocketUrl(liveSocket: string): string {
  if (/^wss?:\/\//.test(liveSocket)) return liveSocket;
  return `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}${liveSocket}`;
}

/** Binary search for the cue containing `tMs`; null when in a gap. */
function findCue(cues: Cue[], tMs: number): Cue | null {
  let lo = 0;
  let hi = cues.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const c = cues[mid];
    if (!c) return null;
    if (tMs < c.s) hi = mid - 1;
    else if (tMs >= c.e) lo = mid + 1;
    else return c;
  }
  return null;
}

interface SubtitleStripProps {
  platform: 'youtube' | 'twitch';
  videoId: string;
  initialAppearance?: unknown;
  /**
   * Live subtitles: the hub's viewer socket for this video, as a same-origin
   * path or an absolute ws(s) address (lib/subtitles/live-subs.ts). When set,
   * lines come from that socket as they are spoken instead of from
   * /api/subtitles. The socket opens only while the viewer has the rail on:
   * the first viewer of a stream starts a run on the owner's Mac, so nothing
   * connects on page load.
   */
  liveSocket?: string;
  /** Gates the "don't show again" checkbox in the accuracy notice. */
  signedIn?: boolean;
  /** True when the signed-in viewer already ticked "don't show again". */
  noticeAcknowledged?: boolean;
}

/**
 * The subtitle rail under the player.
 *
 * Live subtitles belong to one stream: the rail's on/off state, the hub's last
 * answer, the lines received and what was seen of the player all describe that
 * stream and no other. So a strip that is given another live stream (or goes
 * from live to archive, or back) starts over as a new component: the first
 * stream's socket is closed, nothing of it stays on screen, and the new stream
 * waits for its own button press. Archive tracks keep one component across
 * videos, as before.
 */
export function SubtitleStrip(props: SubtitleStripProps) {
  const stream = props.liveSocket ? `live|${props.platform}|${props.videoId}|${props.liveSocket}` : 'archive';
  return <SubtitleStripBody key={stream} {...props} />;
}

function SubtitleStripBody({
  platform,
  videoId,
  signedIn = false,
  noticeAcknowledged = false,
  initialAppearance,
  liveSocket,
}: SubtitleStripProps) {
  const { t } = useI18n();
  const [appearance, setAppearance] = useState(() => parseSubtitleAppearance(initialAppearance));
  const [savedAppearance, setSavedAppearance] = useState(() => parseSubtitleAppearance(initialAppearance));
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const [file, setFile] = useState<SubtitleFile | null>(null);
  // Pipeline pill state while no track exists yet (null = no job, render
  // nothing — the pre-existing behavior for ineligible streams).
  const [job, setJob] = useState<SubtitleJob | null>(null);
  /**
   * Interpolated display percentage. The server's pct moves in chunky steps
   * (per translate batch / per throttled ASR write, plus CDN + poll lag), so
   * the pill drifts the displayed value forward at the rate observed between
   * the last two DISTINCT server values — capped at +12 beyond the last
   * server truth and at 99, and snapped back to truth on every poll. A real
   * stall therefore still reads as a stall: the drift runs into its cap and
   * freezes instead of inventing progress forever.
   */
  const [displayPct, setDisplayPct] = useState<number | null>(null);
  const jobObsRef = useRef<{ stage: string; pct: number; at: number; rate: number } | null>(null);
  // Starts OFF: the rail is opt-in so nobody reads machine-translated cues
  // without having seen the accuracy notice first.
  const [enabled, setEnabled] = useState(false);
  const [acked, setAcked] = useState(noticeAcknowledged);
  const [noticeOpen, setNoticeOpen] = useState(false);
  const live = !!liveSocket;
  const [liveState, setLiveState] = useState<LiveUiState>('idle');
  // Whether this viewer is watching (lib/subtitles/live-attention.ts). The
  // socket is held only while they are: an open socket keeps a paid run going.
  // One component serves one live stream (SubtitleStrip), so this never
  // describes another stream's player.
  const [attention, setAttention] = useState<LiveAttention>('unstarted');
  const attentionRef = useRef<LiveAttention>('unstarted');
  // Live lines received so far, kept across reconnects and pauses.
  const liveCuesRef = useRef<LiveCue[]>([]);
  const [cue, setCue] = useState<Cue | null>(null);
  // Freeze the selected line when Report is clicked. Playback continues
  // behind the dialog, but the report target must not move with it.
  const [options, setOptions] = useState<{ cue: Cue | null } | null>(null);
  const [feedbackCue, setFeedbackCue] = useState<Cue | null>(null);
  // The active cue is also kept in a ref so the poll loop can skip the
  // setState when the cue hasn't changed (avoids 4 re-renders/second).
  const cueRef = useRef<Cue | null>(null);
  // null = docked (the default); a position = floating there.
  const [float, setFloat] = useState<FloatPos | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ dx: number; dy: number } | null>(null);
  const resizeRef = useRef<{
    x: number;
    y: number;
    start: Required<FloatPos>;
  } | null>(null);

  // Storage reads happen after mount so the server-rendered markup and the
  // first client render agree (both start docked + collapsed).
  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      setFloat(loadFloat());
      const ack = noticeAcknowledged || readSessionAck();
      setAcked(ack);
      // The settings page can make subtitles start on or off; `last` follows
      // the viewer's last choice. Never before the accuracy notice.
      // Live subtitles never start by themselves: turning them on starts a run.
      const preferred = readUiPrefs().watchSubtitles;
      if (!live && ack && (preferred === 'on' || (preferred === 'last' && readOnPref()))) setEnabled(true);
    });
    return () => {
      active = false;
    };
  }, [noticeAcknowledged, live]);

  // A viewport resize can strand a previously saved panel outside the new
  // bounds. Re-clamp using the live content height, including growth beyond
  // an explicit minimum height. Display only — deliberately NOT persisted: the
  // clamp is lossy on both size axes, and a transient small viewport (mobile
  // keyboard, docked DevTools, split-screen) would otherwise overwrite the
  // viewer's chosen size for good. `loadFloat` clamps on read, so an
  // oversized stored preference is still made safe on the next mount.
  useEffect(() => {
    if (!float) return;
    const onResize = () => {
      setFloat((f) => {
        if (!f) return f;
        const next = clampPos(f, panelRef.current?.getBoundingClientRect().height);
        return sameFloatPos(f, next) ? f : next;
      });
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
    // Re-attach only when floating toggles, not on every move frame.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [float !== null]);

  // Stored height is a minimum. Observe every floating panel: a later cue can wrap to more
  // lines than the cue that was visible when the panel detached. Reposition
  // the bottom edge only when growth would otherwise leave the viewport.
  useEffect(() => {
    const el = panelRef.current;
    if (!float || !enabled || !el) return;
    const observer = new ResizeObserver(() => {
      const measuredHeight = el.getBoundingClientRect().height;
      setFloat((current) => {
        if (!current) return current;
        const next = clampPos(current, measuredHeight);
        if (sameFloatPos(current, next)) return current;
        return next;
      });
    });
    observer.observe(el);
    return () => observer.disconnect();
    // Re-attach when the floating panel actually mounts, including opt-in.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [float !== null, enabled, file !== null]);

  const detach = useCallback(() => {
    const rect = panelRef.current?.getBoundingClientRect();
    const next = clampPos(
      {
        x: rect?.left ?? 24,
        yb: rect?.top ?? window.innerHeight - 60,
        w: rect?.width ?? 480,
      },
      rect?.height,
    );
    setFloat(next);
    saveFloat(next);
  }, []);

  const dock = useCallback(() => {
    setFloat(null);
    saveFloat(null);
  }, []);

  /**
   * The rail's front door. An acknowledged viewer goes straight to cues; a
   * first-timer gets the accuracy notice and only reaches cues by accepting it.
   */
  const requestEnable = useCallback(() => {
    if (acked) {
      setEnabled(true);
      saveOnPref(true);
      return;
    }
    setNoticeOpen(true);
  }, [acked]);

  const acceptNotice = useCallback((remember: boolean) => {
    setNoticeOpen(false);
    setAcked(true);
    writeSessionAck();
    setEnabled(true);
    saveOnPref(true);
    // Fire-and-forget: the cues shouldn't wait on a DB round-trip, and a failed
    // write only costs the viewer one more notice next session.
    if (remember) void acknowledgeAiSubtitleNoticeAction().catch(() => {});
  }, []);

  const disable = useCallback(() => {
    setEnabled(false);
    setLiveState('idle');
    setFeedbackCue(null);
    setOptions(null);
    saveOnPref(false);
  }, []);

  const onGripPointerDown = useCallback(
    (e: React.PointerEvent<HTMLButtonElement>) => {
      // Pointer capture keeps move events flowing to the grip even while the
      // cursor crosses the YouTube iframe.
      e.currentTarget.setPointerCapture(e.pointerId);
      const rect = panelRef.current?.getBoundingClientRect();
      dragRef.current = {
        dx: e.clientX - (rect?.left ?? e.clientX),
        // Offset from the pointer to the panel's BOTTOM edge — the anchor.
        dy: (rect?.bottom ?? e.clientY) - e.clientY,
      };
      if (!float) detach();
    },
    [float, detach],
  );

  const onGripPointerMove = useCallback((e: React.PointerEvent<HTMLButtonElement>) => {
    const d = dragRef.current;
    if (!d) return;
    setFloat((f) =>
      f ? { ...f, x: e.clientX - d.dx, yb: e.clientY + d.dy } : f,
    );
  }, []);

  const onGripPointerUp = useCallback((e: React.PointerEvent<HTMLButtonElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    setFloat((f) => {
      if (!f) return f;
      const next = clampPos(f, panelRef.current?.getBoundingClientRect().height);
      saveFloat(next);
      return next;
    });
  }, []);

  const onResizePointerDown = useCallback((e: React.PointerEvent<HTMLButtonElement>) => {
    if (!float) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = panelRef.current?.getBoundingClientRect();
    if (!rect) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    resizeRef.current = {
      x: e.clientX,
      y: e.clientY,
      start: {
        x: rect.left,
        yb: rect.bottom,
        w: rect.width,
        h: rect.height,
      },
    };
  }, [float]);

  const onResizePointerMove = useCallback((e: React.PointerEvent<HTMLButtonElement>) => {
    const resizing = resizeRef.current;
    if (!resizing) return;
    e.preventDefault();
    setFloat(
      resizeSubtitleFloatPosition(
        resizing.start,
        e.clientX - resizing.x,
        e.clientY - resizing.y,
        viewportSize(),
      ),
    );
  }, []);

  const onResizePointerUp = useCallback((e: React.PointerEvent<HTMLButtonElement>) => {
    if (!resizeRef.current) return;
    resizeRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    setFloat((f) => {
      if (!f) return f;
      const next = clampPos(f, f.h);
      saveFloat(next);
      return next;
    });
  }, []);

  const onResizeKeyDown = useCallback((e: React.KeyboardEvent<HTMLButtonElement>) => {
    let dx = 0;
    let dy = 0;
    const step = e.shiftKey ? 32 : 16;
    if (e.key === 'ArrowLeft') dx = -step;
    else if (e.key === 'ArrowRight') dx = step;
    else if (e.key === 'ArrowUp') dy = -step;
    else if (e.key === 'ArrowDown') dy = step;
    else return;
    e.preventDefault();
    setFloat((f) => {
      if (!f) return f;
      const rect = panelRef.current?.getBoundingClientRect();
      if (!rect) return f;
      const next = resizeSubtitleFloatPosition(
        {
          x: rect.left,
          yb: rect.bottom,
          w: rect.width,
          h: rect.height,
        },
        dx,
        dy,
        viewportSize(),
      );
      // Left/Right are a width-only intent. The helper always returns an
      // explicit `h` (the measured content height), which would silently end
      // auto-height mode and freeze the panel at one cue's height.
      const applied = dy === 0 && f.h == null ? { x: next.x, yb: next.yb, w: next.w } : next;
      saveFloat(applied);
      return applied;
    });
  }, []);

  useEffect(() => {
    if (liveSocket) return;
    let cancelled = false;
    let timer: number | null = null;
    const load = () => {
      fetch(`/api/subtitles/${platform}/${encodeURIComponent(videoId)}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((d: (SubtitleFile & Partial<SubtitleJob>) | null) => {
          if (cancelled || !d) return;
          if (Array.isArray(d.cues) && d.cues.length > 0) {
            setJob(null);
            // ASR end stamps cut out early (speaking time, not reading time,
            // and often before the voice finishes) — bridge sub-15s gaps to
            // the next cue and stretch long lines to reading speed.
            setFile({
              ...d,
              cues: applyReadingFloor(
                d.cues.map((storedCue) => ({ ...storedCue, rawE: storedCue.e })),
              ),
            });
            return;
          }
          // No track yet, but the local pipeline is queued for / working on
          // this stream — show the pill and keep polling until cues land.
          if (d.status === 'pending' || d.status === 'processing') {
            const stage = d.stage ?? 'queued';
            const pct = d.pct ?? null;
            // Feed the interpolation: a rate exists once two distinct server
            // values for the same stage have been seen. An unchanged pct
            // keeps the previous observation, so the drift keeps running
            // (into its cap) instead of resetting on every quiet poll.
            if (d.status === 'processing' && typeof pct === 'number') {
              const obs = jobObsRef.current;
              const now = Date.now();
              if (!obs || obs.stage !== stage) {
                jobObsRef.current = { stage, pct, at: now, rate: 0 };
              } else if (pct > obs.pct) {
                jobObsRef.current = {
                  stage,
                  pct,
                  at: now,
                  rate: (pct - obs.pct) / Math.max(now - obs.at, 1),
                };
              }
            } else {
              jobObsRef.current = null;
            }
            setJob({ status: d.status, stage, pct });
            timer = window.setTimeout(load, JOB_POLL_MS);
            return;
          }
          // Any other answer ('none': the row is gone, or a solo stream is
          // 'waiting' for plan capacity) means nothing is coming: drop a pill
          // an earlier poll put up, and stop polling.
          jobObsRef.current = null;
          setJob(null);
        })
        .catch(() => {});
    };
    load();
    return () => {
      cancelled = true;
      if (timer != null) window.clearTimeout(timer);
    };
  }, [platform, videoId, liveSocket]);

  // Live subtitles: one read-only socket while the rail is on. The hub answers
  // with a `state` frame (starting, live, or a refusal) and then the lines.
  // Every line upserts by start time, stamped with the player time it arrived
  // at: a player at the live edge has already played the words, so the line
  // gets a display slot from its arrival, fixed once (mergeLiveCue,
  // liveDisplayCues). The reading floor runs over the whole list again because
  // a new line bounds how far the previous one may extend; it never bridges
  // gaps here, or a line already off the screen would come back.
  // After a refusal the page acts on the state frame, not on the close that
  // follows it: stop for good, or ask again slowly (liveRetryFor). A dropped
  // connection retries from 5 s. All retries stop 20 minutes into an outage:
  // the clock starts when the feed is lost (or at activation, until it is
  // first served), not at the last line, so a long silence on a healthy
  // connection does not use it up; refusals and failed handshakes never
  // restart it.
  // The socket is open only while the viewer is watching: with the player not
  // started, paused for longer than the grace, or the tab in the background,
  // this effect is torn down (closing the socket, so the hub can stop the run)
  // and runs again when they are back. Lines already received are kept.
  const watching = attention === 'watching';
  useEffect(() => {
    if (!liveSocket || !enabled || !watching) return;
    let stopped = false;
    let ws: WebSocket | null = null;
    let timer: number | null = null;
    let attempt = 0;
    // When the feed was lost: the activation until the hub first serves this
    // page, then each time a served connection drops or is refused. Null
    // while it is being served.
    let downSince: number | null = Date.now();
    const served = () => {
      attempt = 0;
      downSince = null;
    };
    const downFor = () => {
      downSince ??= Date.now();
      return Date.now() - downSince;
    };
    let raw: LiveCue[] = liveCuesRef.current;
    const url = liveSocketUrl(liveSocket);
    const retryLater = (pace: 'fast' | 'slow') => {
      const delay = liveReconnectDelay(attempt, downFor(), pace);
      attempt += 1;
      if (delay == null) setLiveState('gave-up');
      else timer = window.setTimeout(connect, delay);
    };
    /** The hub refused (a state frame, or the close code when the frame was lost). */
    const refused = (state: LiveFeedState) => {
      setLiveState(state);
      if (liveRetryFor(state) === 'slow') retryLater('slow');
    };
    function connect() {
      // Checked again here, not only when the retry was scheduled: a timer
      // can fire late (a suspended tab) and must not reopen after the cutoff.
      if (stopped) return;
      if (downFor() >= LIVE_GIVE_UP_MS) {
        setLiveState('gave-up');
        return;
      }
      let socket: WebSocket;
      try {
        socket = new WebSocket(url);
      } catch {
        setLiveState('gave-up');
        return;
      }
      ws = socket;
      // A waiting message stays up across slow retries; otherwise show the attempt.
      setLiveState((s) => (s === 'busy' || s === 'unavailable' ? s : 'connecting'));
      let settled = false;
      socket.onmessage = (ev) => {
        if (settled) return;
        const state = parseLiveState(ev.data);
        if (state === 'starting' || state === 'live') {
          served();
          setLiveState(state);
          return;
        }
        if (state) {
          // The close that follows a refusal can arrive seconds later: act now.
          settled = true;
          if (ws === socket) ws = null;
          try {
            socket.close(1000, 'bye');
          } catch {}
          refused(state);
          return;
        }
        const parsed = parseLiveCueMessage(ev.data);
        if (!parsed) return;
        served();
        setLiveState('live');
        const t = getCurrentPlayerTime();
        const next = mergeLiveCue(raw, t == null ? parsed : { ...parsed, at: Math.round(t * 1000) });
        if (next === raw) return;
        raw = next;
        liveCuesRef.current = raw;
        setFile({
          videoId,
          sourceLang: 'ja',
          targetLang: 'zh-Hant',
          model: 'live',
          cues: applyReadingFloor(liveDisplayCues(raw).map((c) => ({ ...c, rawE: c.e })), { bridgeGaps: false }),
        });
      };
      socket.onclose = (ev) => {
        if (ws === socket) ws = null;
        if (stopped || settled) return;
        settled = true;
        const state = liveStateForClose(ev.code);
        if (state) refused(state);
        // 1008: the hub cut this page off (policy); do not knock again.
        else if (ev.code === 1008) setLiveState('off');
        else {
          setLiveState('connecting');
          retryLater('fast');
        }
      };
    }
    connect();
    const halt = () => {
      stopped = true;
      if (timer != null) window.clearTimeout(timer);
      timer = null;
      try {
        ws?.close(1000, 'bye');
      } catch {}
      ws = null;
    };
    // The browser is about to stop this page's timers: a frozen or sleeping
    // tab (`freeze`), or the page leaving for the back/forward cache
    // (`pagehide`). Let go of the socket and any waiting retry here,
    // synchronously: an effect cleanup scheduled through React might not run
    // before the page stops. (The sampling loop below resets what it has seen
    // on the same events, so nothing reconnects until the player is seen
    // playing again.)
    document.addEventListener('freeze', halt);
    window.addEventListener('pagehide', halt);
    return () => {
      document.removeEventListener('freeze', halt);
      window.removeEventListener('pagehide', halt);
      halt();
    };
  }, [liveSocket, videoId, enabled, watching]);

  // Tick the interpolated percentage every 2s while a processing job with a
  // known pct is on screen. The bar's CSS width transition smooths the
  // per-digit steps into a continuous crawl.
  useEffect(() => {
    if (!job || job.status !== 'processing' || typeof job.pct !== 'number') {
      const resetId = window.setTimeout(() => setDisplayPct(null), 0);
      return () => window.clearTimeout(resetId);
    }
    const tick = () => {
      const obs = jobObsRef.current;
      if (!obs) {
        setDisplayPct(job.pct);
        return;
      }
      const drift = Math.min(obs.rate * (Date.now() - obs.at), 12);
      setDisplayPct(Math.min(Math.floor(obs.pct + drift), 99));
    };
    const initialId = window.setTimeout(tick, 0);
    const id = window.setInterval(tick, 2000);
    return () => {
      window.clearTimeout(initialId);
      window.clearInterval(id);
    };
  }, [job]);

  // The poll loop reads cues through a ref and restarts only when a track
  // appears or the rail is toggled: a live feed replaces `file` with every
  // line, which must not reset the usage measure or re-send 'attempted'.
  const fileRef = useRef<SubtitleFile | null>(null);
  useEffect(() => {
    fileRef.current = file;
  }, [file]);
  const hasFile = file !== null;
  // Live mode shows the rail (with its status line) before the first line
  // arrives; the loop must not restart when that line creates `file`.
  const railOn = enabled && (live || hasFile);
  useEffect(() => {
    if (!railOn) return;
    trackUsage('ai_subtitles', 'attempted');
    const usage = new PlaybackMeasure();
    // Live only: a fresh tracker each time the rail is turned on, so the
    // socket waits for this activation's player to be seen playing.
    const tracker = live ? new LiveAttentionTracker() : null;
    const see = (seen: LiveAttention) => {
      if (seen === attentionRef.current) return;
      attentionRef.current = seen;
      setAttention(seen);
    };
    // When the browser announces that it is stopping the page (`freeze`,
    // `pagehide`), forget what was seen: the player may move a little more
    // before it is paused, unseen by any reading, and that must not count as
    // playback when the page comes back. Registered for as long as the rail
    // samples, whether or not a socket is open at that moment.
    const suspend = () => {
      tracker?.reset();
      see('unstarted');
    };
    if (tracker) {
      document.addEventListener('freeze', suspend);
      window.addEventListener('pagehide', suspend);
    }
    const id = window.setInterval(() => {
      const t = getCurrentPlayerTime();
      const visible = document.visibilityState === 'visible';
      const cues = fileRef.current?.cues ?? [];
      const next = t == null ? null : findCue(cues, t * 1000);
      usage.sample(t, !!next?.zh && visible, Date.now(), getUsageContext());
      if (usage.seconds >= 5) trackUsage('ai_subtitles');
      if (next !== cueRef.current) {
        cueRef.current = next;
        setCue(next);
      }
      // A monotonic clock: a system clock that is set back must not restart a grace.
      if (tracker) see(tracker.sample(t, visible, performance.now()));
    }, 250);
    return () => {
      window.clearInterval(id);
      if (tracker) {
        document.removeEventListener('freeze', suspend);
        window.removeEventListener('pagehide', suspend);
        see('unstarted');
      }
    };
  }, [railOn, live]);

  useUsageExposure('ai_subtitles', !!file || live);

  // Live only, while no line is on screen: what the feed is doing. Once lines
  // have arrived, the gaps between them stay blank.
  // A refusal that will not be retried stays up. Otherwise, while the socket
  // is closed because nobody is watching, the rail says what brings it back.
  const liveStatus =
    !live || cue
      ? null
      : liveState !== 'idle' && liveState !== 'live' && LIVE_FINAL_STATES.has(liveState)
        ? t(LIVE_STATUS_KEY[liveState])
        : attention === 'unstarted'
          ? t('watch.liveSubsPlayToStart')
          : attention !== 'watching'
            ? t('watch.liveSubsPaused')
            : liveState === 'idle'
              ? null
              : liveState === 'live'
                ? (hasFile ? null : t('watch.liveSubsWaiting'))
                : t(LIVE_STATUS_KEY[liveState]);

  const floating = float !== null;
  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel || !railOn) return;
    fitSubtitleLines(panel);
    let width = panel.clientWidth;
    const observer = new ResizeObserver(() => {
      if (panel.clientWidth === width) return;
      width = panel.clientWidth;
      fitSubtitleLines(panel);
    });
    observer.observe(panel);
    let active = true;
    void document.fonts?.ready.then(() => { if (active) fitSubtitleLines(panel); });
    return () => { active = false; observer.disconnect(); };
  }, [cue, liveStatus, appearance.fontSize, appearance.showJapanese, railOn, floating]);

  if (!file && !live) {
    if (!job) return null;
    // Pipeline pill: read-only, no interaction — it exists so an eligible
    // stream reads "subtitles are coming" instead of nothing at all.
    const stageLabel =
      job.status === 'pending'
        ? null
        : job.stage === 'downloading'
          ? t('watch.subsStageDownloading')
          : job.stage === 'asr'
            ? t('watch.subsStageAsr')
            : t('watch.subsStageTranslating');
    const showPct = job.status === 'processing' && typeof job.pct === 'number';
    const pctShown = displayPct ?? job.pct;
    return (
      <div className="ts-watch-subs ts-watch-subs--collapsed">
        <div className="ts-watch-subs__pill" role="status">
          <SubtitleWorkingIcon />
          <span className="ts-watch-subs__pill-text">
            {job.status === 'pending' ? t('watch.subsPending') : t('watch.subsProcessing')}
            {stageLabel ? ` · ${stageLabel}` : ''}
            {showPct ? ` ${pctShown}%` : ''}
          </span>
          {showPct ? (
            <span className="ts-watch-subs__pill-bar" aria-hidden="true">
              <span
                className="ts-watch-subs__pill-fill"
                style={{ width: `${pctShown}%` }}
              />
            </span>
          ) : null}
        </div>
      </div>
    );
  }

  const notice = noticeOpen ? (
    <SubtitleNotice
      signedIn={signedIn}
      onAccept={acceptNotice}
      onCancel={() => setNoticeOpen(false)}
    />
  ) : null;

  if (!enabled) {
    return (
      <div className="ts-watch-subs ts-watch-subs--collapsed">
        <button
          type="button"
          className="ts-watch-subs__toggle ts-watch-subs__toggle--enable"
          onClick={requestEnable}
        >
          <svg
            className="ts-watch-subs__cc-icon"
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <rect x="2" y="5" width="20" height="14" rx="3" />
            <path d="M10.2 10.2a2.2 2.2 0 1 0 0 3.6" />
            <path d="M16.7 10.2a2.2 2.2 0 1 0 0 3.6" />
          </svg>
          {t(live ? 'watch.liveSubsEnable' : 'watch.subsEnable')}
        </button>
        <span className="ts-watch-subs__prompt">
          {t(live ? 'watch.liveSubsPrompt' : 'watch.subsPrompt')}
        </span>
        {notice}
      </div>
    );
  }

  return (
    <div
      ref={panelRef}
      className={float ? 'ts-watch-subs ts-watch-subs--floating' : 'ts-watch-subs'}
      style={{
        ...subtitleAppearanceStyle(appearance),
        '--subs-ja-reserve': appearance.showJapanese ? '1' : '0',
        ...(float ? {
          left: float.x, top: float.yb, width: float.w,
          ...(float.h == null ? {} : { minHeight: float.h }),
        } : {}),
      } as CSSProperties}
      aria-live="off"
    >
      <button
        type="button"
        className="ts-watch-subs__grip"
        title={float ? t('watch.subsDragMove') : t('watch.subsDragFloat')}
        aria-label={float ? t('watch.subsDragMove') : t('watch.subsDragFloat')}
        onPointerDown={onGripPointerDown}
        onPointerMove={onGripPointerMove}
        onPointerUp={onGripPointerUp}
        onPointerCancel={onGripPointerUp}
      >
        ⠿
      </button>
      <div className="ts-watch-subs__lines">
        {/* Each line carries its own language so screen readers switch
            voices between the translation and the transcript. */}
        {liveStatus ? (
          // In the interface language, so no `lang` override.
          <div className="ts-watch-subs__zh ts-watch-subs__status" role="status">
            {liveStatus}
          </div>
        ) : (
          <div className="ts-watch-subs__zh" lang={file?.targetLang ?? 'zh-Hant'}>
            {cue?.zh ?? ' '}
          </div>
        )}
        {appearance.showJapanese ? (
          <div className="ts-watch-subs__ja" lang={file?.sourceLang ?? 'ja'}>
            {cue?.ja ?? ' '}
          </div>
        ) : null}
      </div>
      <div className="ts-watch-subs__controls">
        <button
          type="button"
          className="ts-watch-subs__toggle ts-watch-subs__icon"
          title={t('watch.subsAppearance')}
          aria-label={t('watch.subsAppearance')}
          aria-haspopup="dialog"
          onClick={() => setAppearanceOpen(true)}
        >
          Aa
        </button>
        {signedIn && file?.revision ? (
          <button
            type="button"
            className="ts-watch-subs__toggle ts-watch-subs__icon"
            aria-label={t('watch.subsFeedbackReport')}
            aria-haspopup="dialog"
            // A cue whose stored end equals its start (two events on one
            // millisecond collapse to that) renders via the reading floor
            // but the action and the DB CHECK both refuse it; never offer a
            // report the server must reject. None exist today.
            disabled={!(cue && (cue.rawE ?? cue.e) > cue.s)}
            title={cue ? t('watch.subsFeedbackReport') : t('watch.subsFeedbackNoCue')}
            onClick={() => {
              if (cue && (cue.rawE ?? cue.e) > cue.s) {
                setFeedbackCue({ ...cue, e: cue.rawE ?? cue.e });
              }
            }}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"
              strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M5 21V4m0 0c5-4 9 4 14 0v11c-5 4-9-4-14 0" />
            </svg>
          </button>
        ) : null}
        <button type="button" className="ts-watch-subs__toggle ts-watch-subs__icon"
          onClick={float ? dock : detach} title={t(float ? 'watch.subsDock' : 'watch.subsFloat')}
          aria-label={t(float ? 'watch.subsDock' : 'watch.subsFloat')}>
          <span aria-hidden>{float ? '⌖' : '↗'}</span>
        </button>
        <button type="button" className="ts-watch-subs__toggle ts-watch-subs__icon" onClick={disable}
          title={t('watch.subsHide')} aria-label={t('watch.subsHide')}>
          <span aria-hidden>×</span>
        </button>
      </div>
      <button type="button" className="ts-watch-subs__more" aria-label={t('watch.subsOptions')}
        aria-haspopup="dialog" aria-expanded={options !== null}
        onClick={() => setOptions({ cue: cue ? { ...cue, e: cue.rawE ?? cue.e } : null })}>⋯</button>
      <span className="ts-watch-subs__tag">{t(live ? 'watch.liveSubsLabel' : 'watch.subsLabel')}</span>
      {options ? <SubtitleOptions cue={options.cue} sourceLang={file?.sourceLang ?? 'ja'}
        targetLang={file?.targetLang ?? 'zh-Hant'} floating={float !== null}
        canReport={signedIn && !!file?.revision && (!options.cue || options.cue.e > options.cue.s)}
        onClose={() => setOptions(null)}
        onAppearance={() => { setOptions(null); setAppearanceOpen(true); }}
        onReport={() => { setFeedbackCue(options.cue); setOptions(null); }}
        onFloat={() => { setOptions(null); if (float) dock(); else detach(); }}
        onHide={disable} /> : null}
      {float ? (
        <button
          type="button"
          className="ts-watch-subs__resize"
          title={t('watch.subsResize')}
          aria-label={t('watch.subsResize')}
          onPointerDown={onResizePointerDown}
          onPointerMove={onResizePointerMove}
          onPointerUp={onResizePointerUp}
          onPointerCancel={onResizePointerUp}
          onKeyDown={onResizeKeyDown}
        >
          <span aria-hidden>⌟</span>
        </button>
      ) : null}
      {appearanceOpen ? (
        <SubtitleAppearanceDialog
          value={appearance} savedValue={savedAppearance} signedIn={signedIn}
          onChange={setAppearance} onSaved={setSavedAppearance}
          onClose={() => setAppearanceOpen(false)}
        />
      ) : null}
      {feedbackCue && file?.revision ? (
        <SubtitleFeedbackDialog
          platform={platform}
          videoId={videoId}
          trackRevision={file.revision}
          targetLang={file?.targetLang ?? 'zh-Hant'}
          cue={feedbackCue}
          onClose={() => setFeedbackCue(null)}
        />
      ) : null}
      {notice}
    </div>
  );
}
