'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '@/components/i18n-provider';
import { STREAM_VIEWERS_EVENT, type StreamViewersEventDetail, STREAM_STATUS_EVENT, shouldRebuildEmbedOnGoLive, type StreamStatus, type StreamStatusEventDetail } from '@/components/stream-live-state';
import { clearHost, FIRST_PARTY_PLAYER_HOST_PROPS, mountHostedIframe } from '@/lib/detached-dom';
import { loadYouTubeIframeApi, type YouTubeIframePlayer } from '@/lib/youtube/iframe-api';
import { SEEK_EVENT, type SeekEventDetail } from './_description';
import { registerPlayerTimeGetter, registerPlayerDurationGetter } from './_player-time';
import { registerUsagePlayer } from '@/lib/usage/playback';
import '@/components/share-menu.css';

// Opt-in diagnostic logging for the watch player handshake. Off by default;
// flip via `localStorage.setItem('ts-watch-debug', '1')` and reload to capture
// timestamps for iframe mount → load → YT API ready → YT.Player wrap.
// Useful when the embed intermittently fails to start playback or freezes.
function dlog(event: string, extra?: Record<string, unknown>): void {
  if (typeof window === 'undefined') return;
  try {
    if (window.localStorage.getItem('ts-watch-debug') !== '1') return;
  } catch {
    return;
  }
  console.log(`[ts-watch] ${event}`, { t: Math.round(performance.now()), ...extra });
}

interface Props {
  platform: 'youtube' | 'twitch';
  videoId: string;
  /** For Twitch, this is the channel login (e.g. 'shroud'). Optional — adapter persists this in stream metadata. */
  channelHandle: string | null;
  /**
   * Request playback as soon as the player is ready. A false → true change
   * also requests playback from an already-mounted player.
   */
  autoPlay?: boolean;
  /**
   * Consume a one-shot autoplay request after Twitch starts or pauses. A
   * visibility-policy block intentionally does not consume it so the caller
   * may retry after an overlapping picker closes.
   */
  onAutoplaySettled?: () => void;
  /**
   * The page itself may be covering this player: the docked multi-view
   * picker is open. Twitch pauses a player the page started (the `k` key,
   * multi-view's start request) while anything covers it, so one it paused
   * that way is played again once this turns false. A pause the viewer made
   * stays. YouTube does not pause covered players.
   */
  covered?: boolean;
  /**
   * Controlled mute state. Multi-view starts with only the original primary
   * audible and preserves each stream's setting when windows move.
   * Applied through the platform APIs so toggling does not reload the iframe.
   */
  muted?: boolean;
  /**
   * Re-send `muted` to the platform API whenever this changes, even when
   * `muted` itself did not. Native embed controls change mute without telling
   * us, so a caller that must enforce its mute state (multi-view audio
   * following the main window) bumps this.
   */
  muteEpoch?: number;
  /** When set, keyboard `m` / volume-up report mute changes instead of writing the API directly. */
  onMutedChange?: (muted: boolean) => void;
  /**
   * Bind window-level keyboard shortcuts (Space, ←/→, ↑/↓, j/l, m, f) to this
   * player. Should be true for exactly one player on the page — the focused
   * video tile in multi-view (page primary if the focused tile is chat).
   */
  enableKeyboard?: boolean;
  /**
   * Publish current time / duration and listen for SEEK_EVENT. Page primary
   * only: notes and watch-progress belong to the host stream, not a guest POV.
   * Defaults to `enableKeyboard` so a single-player watch page stays unchanged.
   */
  trackPlayback?: boolean;
  /**
   * Render the archived VOD rather than the channel's current broadcast. Only
   * affects Twitch (YouTube embeds by videoId for both live and ended).
   */
  isEnded?: boolean;
  /**
   * Resume point in seconds. Set from the viewer's saved watch progress (or a
   * `?t=` link) so reopening an archive picks up where they left off. Ignored
   * on live streams, and only honoured by the keyboard players — multi-view
   * secondary tiles always start at the live edge.
   */
  startSeconds?: number | null;
  /**
   * SSR stream status. The YouTube waiting-room embed (and Twitch's offline
   * splash) does not start the live playlist on its own; a scheduled → live
   * snapshot event rebuilds the iframe. Default `live` for multi-view
   * secondaries, which are live by construction.
   */
  status?: StreamStatus;
  /**
   * YouTube only: report the embed's own title/channel once it loads. Used by
   * multi-view tiles added from a pasted link, which have no database row to
   * label them. Costs nothing — the data arrives with the embed.
   */
  onVideoInfo?: (info: YouTubeVideoInfo) => void;
}

export interface YouTubeVideoInfo {
  title: string | null;
  author: string | null;
  /** Absent from some player builds; `null` means "not reported". */
  isLive: boolean | null;
}

export function Player({
  platform,
  videoId,
  channelHandle,
  autoPlay = false,
  onAutoplaySettled,
  covered = false,
  muted = false,
  muteEpoch = 0,
  onMutedChange,
  enableKeyboard = false,
  isEnded = false,
  startSeconds = null,
  status = 'live',
  trackPlayback,
  onVideoInfo,
}: Props) {
  const playback = trackPlayback ?? enableKeyboard;
  if (platform === 'youtube') {
    return (
      <YouTubeKeyboardPlayer
        videoId={videoId}
        autoPlay={autoPlay}
        isEnded={isEnded}
        startSeconds={startSeconds}
        status={status}
        muted={muted}
        muteEpoch={muteEpoch}
        onMutedChange={onMutedChange}
        enableKeyboard={enableKeyboard}
        trackPlayback={playback}
        onVideoInfo={onVideoInfo}
      />
    );
  }
  return (
    <TwitchKeyboardPlayer
      videoId={videoId}
      channelHandle={channelHandle}
      autoPlay={autoPlay}
      onAutoplaySettled={onAutoplaySettled}
      covered={covered}
      isEnded={isEnded}
      startSeconds={startSeconds}
      status={status}
      muted={muted}
      muteEpoch={muteEpoch}
      onMutedChange={onMutedChange}
      enableKeyboard={enableKeyboard}
      trackPlayback={playback}
    />
  );
}

// ────────────────────────────────────────────────────────────────────────────
// Keyboard-enabled players
// ────────────────────────────────────────────────────────────────────────────

interface PlayerControls {
  toggle(): void;
  seekRelative(seconds: number): void;
  changeVolume(deltaPercent: number): void;
  toggleMute(): void;
  toggleFullscreen(): void;
}

declare global {
  interface Window {
    Twitch?: {
      Player: TwitchPlayerCtor;
    };
  }
}

type YTPlayerInstance = YouTubeIframePlayer;

interface TwitchPlayerInstance {
  play(): void;
  pause(): void;
  seek(seconds: number): void;
  getCurrentTime(): number;
  getDuration(): number;
  setMuted(b: boolean): void;
  getMuted(): boolean;
  setVolume(v: number): void;
  getVolume(): number;
  addEventListener(event: string, cb: () => void): void;
}

interface TwitchPlayerCtor {
  new (containerId: string, options: Record<string, unknown>): TwitchPlayerInstance;
  PLAY: string;
  PLAYING: string;
  PLAYBACK_BLOCKED: string;
  PAUSE: string;
  ENDED: string;
  ONLINE: string;
  READY: string;
}

let twitchApiPromise: Promise<Window['Twitch']> | null = null;
function loadTwitchApi(): Promise<Window['Twitch']> {
  if (typeof window === 'undefined') return Promise.resolve(undefined);
  if (window.Twitch?.Player) return Promise.resolve(window.Twitch);
  if (twitchApiPromise) return twitchApiPromise;
  twitchApiPromise = new Promise((resolve) => {
    const tag = document.createElement('script');
    tag.src = 'https://player.twitch.tv/js/embed/v1.js';
    tag.async = true;
    tag.onload = () => resolve(window.Twitch);
    document.head.appendChild(tag);
  });
  return twitchApiPromise;
}

/**
 * The embed URL. Shared by the initial render and the live-rejoin reload so
 * the two can never drift — a rejoin that dropped `enablejsapi`/`origin`
 * would come back as a player that accepts no keyboard commands.
 */
function youtubeEmbedSrc(
  videoId: string,
  origin: string,
  autoplay: boolean,
  startSeconds?: number | null,
  muted?: boolean,
): string {
  const params = new URLSearchParams({
    autoplay: autoplay ? '1' : '0',
    modestbranding: '1',
    rel: '0',
    enablejsapi: '1',
    origin,
  });
  // Required for autoplay of non-focused multi-view tiles; toggling later
  // goes through mute()/unMute() so this URL is not rebuilt on mute changes.
  if (muted) params.set('mute', '1');
  // `start` is applied by the embed itself at load, which is why resume goes
  // through the URL rather than a seekTo() after the handshake: no wait for
  // the IFrame API, no visible jump from 0:00, and nothing to retry if the
  // handshake never lands. (`loadVideoById` is off-limits here — it replaces
  // the player with "Video unavailable"; see the rejoin note above.)
  if (startSeconds != null && Number.isFinite(startSeconds) && startSeconds > 0) {
    params.set('start', String(Math.floor(startSeconds)));
  }
  // The main host, not youtube-nocookie.com. When YouTube flags a viewer's IP
  // the embed asks them to "Sign in to confirm you're not a bot". The nocookie
  // host never receives the viewer's youtube.com cookies, so its Sign in button
  // opened a popup and the player stayed blocked (feedback 2026-11-15). This
  // host can carry those cookies where the browser sends them to the embed.
  // Holodex also embeds from www.youtube.com.
  return `https://www.youtube.com/embed/${encodeURIComponent(videoId)}?${params.toString()}`;
}

/**
 * How many times a single mounted player may try to rejoin the live edge.
 *
 * The recovery below fires on ENDED-while-we-think-it-is-live. If that belief
 * is wrong — a stale `isEnded` from a cached RSC payload, a snapshot poll that
 * never reports 'ended' — then a finished VOD reaches its end, reloads, plays
 * to the end again, and loops forever. The 30s rate limit alone does not stop
 * that; it only paces it. A live stream that genuinely fell off the edge is
 * recovered by the first attempt, so a small cap costs nothing real.
 */
const MAX_LIVE_REJOINS = 3;
const LIVE_REJOIN_COOLDOWN_MS = 30_000;
/** Label/liveness retries after onReady; only players with `onVideoInfo` schedule them. */
const VIDEO_INFO_RETRY_MS = [1_000, 3_000, 8_000] as const;

function applyYtMute(player: YTPlayerInstance | null, muted: boolean): void {
  if (!player) return;
  try {
    if (muted) player.mute();
    else player.unMute();
  } catch {
    // handshake not ready
  }
}

function applyTwitchMute(player: TwitchPlayerInstance | null, muted: boolean): void {
  if (!player) return;
  try {
    player.setMuted(muted);
  } catch {
    // ignore
  }
}

function YouTubeKeyboardPlayer({
  videoId,
  autoPlay,
  isEnded,
  startSeconds,
  status,
  muted,
  muteEpoch,
  onMutedChange,
  enableKeyboard,
  trackPlayback,
  onVideoInfo,
}: {
  videoId: string;
  autoPlay: boolean;
  isEnded: boolean;
  startSeconds?: number | null;
  status: StreamStatus;
  muted: boolean;
  muteEpoch: number;
  onMutedChange?: (muted: boolean) => void;
  enableKeyboard: boolean;
  trackPlayback: boolean;
  onVideoInfo?: (info: YouTubeVideoInfo) => void;
}) {
  const { t } = useI18n();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const playerRef = useRef<YTPlayerInstance | null>(null);
  useEffect(() => registerUsagePlayer(() => ({
    position: playerRef.current?.getCurrentTime() ?? null,
    playing: playerRef.current?.getPlayerState() === 1,
  })), [videoId]);
  const [initialAutoPlay] = useState(autoPlay);
  const autoPlayRef = useRef(autoPlay);
  const mutedRef = useRef(muted);
  // Native YouTube controls can diverge from the parent prop. Keep the SDK
  // value across reconstruction, but let a newer parent change override it,
  // including a `muteEpoch` re-send with an unchanged `muted` (otherwise a
  // replacement embed would restore the native state captured before it).
  useLayoutEffect(() => {
    mutedRef.current = muted;
  }, [muted, muteEpoch]);
  const onMutedChangeRef = useRef(onMutedChange);
  onMutedChangeRef.current = onMutedChange;
  const onVideoInfoRef = useRef(onVideoInfo);
  useLayoutEffect(() => {
    onVideoInfoRef.current = onVideoInfo;
  }, [onVideoInfo]);
  // The embed's video data can arrive after onReady, and an autoplaying
  // embed may already be PLAYING when the API attaches (no later state
  // change). onReady, every state change and a few bounded retries all call
  // this. The label and liveness are acquired independently, each reported
  // once per video, and liveness only counts once it is an actual boolean.
  const reportedInfoRef = useRef({ videoId: '', meta: false, live: false });
  const reportVideoInfo = useCallback(() => {
    const report = onVideoInfoRef.current;
    if (!report) return;
    const seen = reportedInfoRef.current.videoId === videoId
      ? reportedInfoRef.current : { videoId, meta: false, live: false };
    reportedInfoRef.current = seen;
    if (seen.meta && seen.live) return;
    try {
      const playing = playerRef.current?.getPlayerState() === 1;
      const data = playerRef.current?.getVideoData?.();
      const title = data?.title?.trim() || null;
      const author = data?.author?.trim() || null;
      // Liveness is only trustworthy once playback starts: a waiting-room
      // embed is not live yet but must keep its live-edge recovery.
      const isLive = playing && typeof data?.isLive === 'boolean' ? data.isLive : null;
      const newLabel = !seen.meta && (title !== null || author !== null);
      const newLiveness = !seen.live && isLive !== null;
      if (!newLabel && !newLiveness) return;
      if (newLabel) seen.meta = true;
      if (newLiveness) seen.live = true;
      dlog('yt:video-info', { title, author, isLive });
      report({ title, author, isLive });
    } catch {
      // Labels are cosmetic; never disturb playback over them.
    }
  }, [videoId]);
  // YouTube live embeds occasionally fall off the live edge: the buffered HLS
  // playlist runs out and the player reports state=0 (ENDED) without fetching
  // new segments, so the user is left staring at the center reload overlay
  // even though the broadcast is still going. We catch that transition via
  // onStateChange and RELOAD THE IFRAME to rejoin live. Skip for ended VODs
  // (state=0 is legitimate there) and rate-limit so a truly-ended broadcast
  // doesn't loop. Refs keep the latest values reachable from inside the
  // player's event handler without re-wrapping the iframe on every render.
  //
  // This used to call `loadVideoById()`, which is what the IFrame API is for
  // — and it is precisely what broke the player. On an <iframe> embed that
  // call does not load anything; the player replaces itself with
  // "Video unavailable · This content isn't available." and the stream is
  // gone until a manual refresh. Verified 2026-08-15 against
  // youtu.be/7Gv0PzobnGw on BOTH www.youtube-nocookie.com and www.youtube.com,
  // so it is not a privacy-domain quirk and switching hosts does not help.
  // Re-pointing the iframe at the embed URL is the only reliable rejoin.
  const isEndedRef = useRef(isEnded || status === 'ended');
  const cancelLiveRecoveryRef = useRef(() => {});
  const requestLiveRecoveryRef = useRef(() => {});
  // Waiting-room embeds stay CUED/UNSTARTED after go-live and never emit
  // ENDED, so the live-edge rejoin below never fires. Snapshot poll reports
  // scheduled → live; rebuild the iframe then. Ignore waiting-room ENDED
  // noise until that flip so it cannot burn the rejoin budget first.
  const awaitingGoLiveRef = useRef(status === 'scheduled');
  // Source waiting rooms have always started automatically on go-live, even
  // when initially idle. A later snapshot correction must not grant that
  // permission to an idle tile whose actual source was already live.
  const sourceGoLiveAllowedRef = useRef(status === 'scheduled');
  const pendingGoLiveRef = useRef(false);
  // The SSR `isEnded` prop is static — commit ae0efe4 stopped /watch from
  // periodically refreshing the RSC, so a stream that ends mid-session never
  // flips it and the rejoin guard below never trips, looping loadVideoById
  // forever. StreamLiveState already polls the snapshot endpoint; listen for
  // its status broadcast and flip isEndedRef when this exact video reports
  // ended. While the snapshot still says 'live' the ref stays false, so the
  // legitimate live-edge rejoin (commit 3a50c50) is preserved.
  // (liveRecoverCountRef and reloadNonce are declared here, ahead of the
  // listener that writes them.)
  const liveRecoverCountRef = useRef(0);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [embedError, setEmbedError] = useState<{
    videoId: string;
    reloadNonce: number;
    code: number;
  } | null>(null);
  const activeEmbedError =
    embedError && embedError.videoId === videoId && embedError.reloadNonce === reloadNonce
      ? embedError.code
      : null;
  const restoreVolumeRef = useRef<number | null>(null);
  const waitingRecoveryRef = useRef({ firstAt: null as number | null, used: false, blocked: false });
  // BUFFERING can establish initial native-play intent, but cannot undo a
  // deliberate pause. Actual PLAYING or an explicit play request can do so.
  const playbackIntentRef = useRef<'idle' | 'play' | 'pause'>(autoPlay ? 'play' : 'idle');
  // SDK commands are asynchronous. Until a state event settles a new play
  // request, a getter can still report the PAUSED state it is resuming from.
  const unconfirmedPlayRef = useRef(false);
  const recordPlaying = useCallback(() => {
    playbackIntentRef.current = 'play';
    unconfirmedPlayRef.current = false;
    waitingRecoveryRef.current.blocked = false;
    // Actual playback supersedes the original waiting room, regardless of
    // whether its scheduled-to-live handover was pending at that moment.
    sourceGoLiveAllowedRef.current = false;
    pendingGoLiveRef.current = false;
    // This observation supersedes an earlier ENDED request, even when the
    // SDK attached after playback and no PLAYING callback will arrive.
    cancelLiveRecoveryRef.current();
  }, []);
  const recordPlayRequest = useCallback(() => {
    playbackIntentRef.current = 'play';
    unconfirmedPlayRef.current = true;
    try {
      if (playerRef.current?.getPlayerState() === 1) recordPlaying();
    } catch { /* The request still expresses intent while the SDK is unavailable. */ }
  }, [recordPlaying]);
  const previousSourceRef = useRef({ videoId, status, isEnded });
  useLayoutEffect(() => {
    const previous = previousSourceRef.current;
    previousSourceRef.current = { videoId, status, isEnded };
    const newVideo = previous.videoId !== videoId;
    const statusChanged = previous.status !== status;
    const endedChanged = previous.isEnded !== isEnded;
    // Only a new source or an explicit prop correction replaces status learned
    // from snapshots. Unrelated renders with the old live props cannot do so.
    if (newVideo || statusChanged || endedChanged) {
      isEndedRef.current = isEnded || status === 'ended';
    }
    if (newVideo || statusChanged) {
      awaitingGoLiveRef.current = status === 'scheduled';
    }
    if (newVideo) {
      // This one-time permission belongs to the source lifetime. Same-video
      // status corrections cannot replenish it or revoke an owed handover.
      sourceGoLiveAllowedRef.current = status === 'scheduled';
      playbackIntentRef.current = autoPlay ? 'play' : 'idle';
      unconfirmedPlayRef.current = false;
      waitingRecoveryRef.current = { firstAt: null, used: false, blocked: false };
    }
    if (newVideo || ((statusChanged || endedChanged) && (status !== 'live' || isEnded))) {
      pendingGoLiveRef.current = false;
      cancelLiveRecoveryRef.current();
    }
  }, [autoPlay, isEnded, status, videoId]);
  const rebuildYouTube = useCallback(() => {
    // Every reconstruction replaces the original waiting room, including
    // normal ENDED recovery and the existing two-snapshot waiting fallback.
    sourceGoLiveAllowedRef.current = false;
    try {
      const actualMuted = playerRef.current?.isMuted();
      if (typeof actualMuted === 'boolean') mutedRef.current = actualMuted;
    } catch { /* Keep the latest mute intent if the SDK is unavailable. */ }
    try {
      const volume = playerRef.current?.getVolume();
      if (volume != null && Number.isFinite(volume)) restoreVolumeRef.current = Math.max(0, Math.min(100, volume));
    } catch { /* A broken SDK must not prevent recovery. */ }
    setReloadNonce(n => n + 1);
  }, []);

  const completeGoLive = useCallback(() => {
    if (!pendingGoLiveRef.current) return;
    if (isEndedRef.current || playbackIntentRef.current === 'pause'
      || (playbackIntentRef.current === 'idle' && !sourceGoLiveAllowedRef.current)) {
      pendingGoLiveRef.current = false;
      return;
    }
    // Keep this one handover until its current SDK can answer and the iframe
    // is visible. Existing READY/state/visibility events retry it; no polling.
    const player = playerRef.current;
    if (!player) return;
    try {
      const state = player.getPlayerState();
      if (state === 2 && unconfirmedPlayRef.current) return;
      if (state === 1 || state === 2 || state === 3) {
        if (state === 1) recordPlaying();
        else if (state === 2) playbackIntentRef.current = 'pause';
        else {
          // Like READY BUFFERING, this establishes initial play intent but
          // cannot override the pause guard above or clear an autoplay block.
          playbackIntentRef.current = 'play';
          sourceGoLiveAllowedRef.current = false;
        }
        unconfirmedPlayRef.current = false;
        pendingGoLiveRef.current = false;
        return;
      }
      if (state !== -1 && state !== 5 && state !== 0) return;
      if (document.visibilityState !== 'visible') return;
      pendingGoLiveRef.current = false;
      if (!sourceGoLiveAllowedRef.current) {
        // A status correction of a live source has no one-time waiting-room
        // entitlement. ENDED must use the existing rejoin budget/deadline;
        // CUED/UNSTARTED keeps the existing two-snapshot fallback.
        if (state === 0) requestLiveRecoveryRef.current();
        return;
      }
      sourceGoLiveAllowedRef.current = false;
      // The authorized reconstruction requests autoplay without proving it
      // started or exempting a later PAUSED getter as an async SDK command.
      playbackIntentRef.current = 'play';
      unconfirmedPlayRef.current = false;
      waitingRecoveryRef.current.used = true;
      cancelLiveRecoveryRef.current();
      dlog('yt:go-live-reload', { videoId });
      rebuildYouTube();
    } catch { /* Preserve the pending handover until the SDK can answer. */ }
  }, [rebuildYouTube, recordPlaying, videoId]);

  useEffect(() => {
    const onStatus = (e: Event) => {
      const detail = (e as CustomEvent<StreamStatusEventDetail>).detail;
      if (!detail || detail.platform !== 'youtube' || detail.videoId !== videoId) return;
      if (detail.status !== 'live') {
        pendingGoLiveRef.current = false;
        cancelLiveRecoveryRef.current();
      }
      if (detail.status === 'scheduled') awaitingGoLiveRef.current = true;
      if (detail.status === 'ended') {
        isEndedRef.current = true;
        awaitingGoLiveRef.current = false;
        dlog('yt:snapshot-ended', { videoId });
      }
      if (detail.status === 'live') {
        liveRecoverCountRef.current = 0;
        if (shouldRebuildEmbedOnGoLive(awaitingGoLiveRef.current ? 'scheduled' : 'live', 'live')) {
          awaitingGoLiveRef.current = false;
          pendingGoLiveRef.current = true;
          completeGoLive();
        }
      }
    };
    // An already-live SSR page has no scheduled→live transition to receive.
    // Two existing successful snapshots can recover its stale waiting iframe
    // once, only when playback was requested. No new polling or route refresh.
    const onSnapshot = (e: Event) => {
      const detail = (e as CustomEvent<StreamViewersEventDetail>).detail;
      const recovery = waitingRecoveryRef.current;
      if (!detail || detail.platform !== 'youtube' || detail.videoId !== videoId) return;
      if (detail.status !== 'live') {
        pendingGoLiveRef.current = false;
        cancelLiveRecoveryRef.current();
      }
      if (detail.status === 'ended') isEndedRef.current = true;
      if (detail.status === 'scheduled') awaitingGoLiveRef.current = true;
      if (detail.status !== 'live' || awaitingGoLiveRef.current || pendingGoLiveRef.current || isEndedRef.current
        || document.visibilityState !== 'visible' || playbackIntentRef.current !== 'play' || recovery.used || recovery.blocked) {
        recovery.firstAt = null;
        return;
      }
      try {
        const state = playerRef.current?.getPlayerState();
        if (state === 1) recordPlaying();
        if (state === 3) {
          // The snapshot gate already requires play intent. BUFFERING settles
          // the old request without claiming PLAYING or clearing a block.
          unconfirmedPlayRef.current = false;
          cancelLiveRecoveryRef.current();
        }
        if (state === 2 && !unconfirmedPlayRef.current) {
          playbackIntentRef.current = 'pause';
          cancelLiveRecoveryRef.current();
        }
        if (state !== -1 && state !== 5) { recovery.firstAt = null; return; }
        const now = Date.now();
        if (recovery.firstAt == null) { recovery.firstAt = now; return; }
        if (now - recovery.firstAt < 15_000) return;
        recovery.used = true;
        rebuildYouTube();
      } catch { /* Keep the user's native controls available. */ }
    };
    window.addEventListener(STREAM_STATUS_EVENT, onStatus);
    window.addEventListener(STREAM_VIEWERS_EVENT, onSnapshot);
    return () => {
      window.removeEventListener(STREAM_STATUS_EVENT, onStatus);
      window.removeEventListener(STREAM_VIEWERS_EVENT, onSnapshot);
    };
  }, [videoId, rebuildYouTube, completeGoLive, recordPlaying]);
  const lastLiveRecoverAtRef = useRef(0);
  // A seek that arrived before the postMessage handshake finished. seekTo()
  // on a not-yet-ready wrapper either throws (caught below) or silently
  // no-ops, and the resume prompt fires exactly in that window — the click
  // reported success while the playhead stayed at 0. Parked here and applied
  // on the player's onReady.
  const pendingSeekRef = useRef<number | null>(null);
  // Bumping this rebuilds the hosted iframe (see the layout effect below).
  // Re-pointing `src` on an existing element is not enough — the previous
  // YT.Player stays registered with the IFrame API and re-applies its state
  // to the reloaded document. The host div stays stable so React never
  // tries to unmount a node the API already replaced.
  // Render the iframe only after we know the page origin — the YT IFrame API
  // requires `origin=<parent>` in the iframe URL for the postMessage handshake.
  // Without it, the wrapped player accepts no commands AND ends up showing a
  // black/idle video. Lazy state runs on client only, so SSR stays clean.
  const [origin, setOrigin] = useState<string | null>(null);
  useEffect(() => {
    setOrigin(window.location.origin);
  }, []);

  const originForSrc = origin ?? '';
  const src = useMemo(
    () =>
      youtubeEmbedSrc(
        videoId,
        originForSrc,
        initialAutoPlay || reloadNonce > 0,
        reloadNonce > 0 ? null : startSeconds,
        mutedRef.current,
      ),
    // `muted` is intentionally omitted — changing mute must not reload the iframe.
    [videoId, originForSrc, initialAutoPlay, reloadNonce, startSeconds],
  );

  useLayoutEffect(() => {
    if (!origin || !hostRef.current) return;
    const host = hostRef.current;
    // Host the iframe outside React's child list. `new YT.Player(iframe)`
    // replaces that node; if React also owned it, the next unmount (live
    // rejoin, SPA nav) threw NotFoundError removeChild (JAVASCRIPT-NEXTJS-4).
    const iframe = mountHostedIframe(host, {
      src,
      title: t('watch.youtubePlayerTitle'),
      allow: 'autoplay; encrypted-media; picture-in-picture; fullscreen',
      className: 'h-full w-full',
    });
    iframeRef.current = iframe;
    let cancelled = false;
    let constructed = false;
    const infoTimers: number[] = [];
    let recoveryTimer: number | null = null;
    let recoveryPending = false;
    const clearRecoveryTimer = () => {
      if (recoveryTimer !== null) window.clearTimeout(recoveryTimer);
      recoveryTimer = null;
    };
    const cancelRecovery = () => {
      recoveryPending = false;
      clearRecoveryTimer();
    };
    cancelLiveRecoveryRef.current = cancelRecovery;
    const isCurrentPlayer = (player: YTPlayerInstance) =>
      !cancelled && iframeRef.current === iframe && playerRef.current === player;
    const recoverLive = () => {
      clearRecoveryTimer();
      if (!recoveryPending) return;
      const player = playerRef.current;
      if (!player || !isCurrentPlayer(player) || isEndedRef.current || awaitingGoLiveRef.current || pendingGoLiveRef.current
        || playbackIntentRef.current !== 'play' || waitingRecoveryRef.current.blocked
        || liveRecoverCountRef.current >= MAX_LIVE_REJOINS) {
        cancelRecovery();
        return;
      }
      try {
        // A late ENDED callback or a resumed player must not be rebuilt.
        if (player.getPlayerState() !== 0) { cancelRecovery(); return; }
      } catch { cancelRecovery(); return; }
      // Keep one pending request while hidden; visibility return rechecks
      // current state and the same deadline, without polling in the background.
      if (document.visibilityState !== 'visible') return;
      const remaining = lastLiveRecoverAtRef.current + LIVE_REJOIN_COOLDOWN_MS - Date.now();
      if (remaining > 0) {
        recoveryTimer = window.setTimeout(recoverLive, remaining);
        return;
      }
      cancelRecovery();
      lastLiveRecoverAtRef.current = Date.now();
      liveRecoverCountRef.current += 1;
      dlog('yt:live-recover', { videoId, attempt: liveRecoverCountRef.current });
      rebuildYouTube();
    };
    const requestLiveRecovery = () => {
      recoveryPending = true;
      recoverLive();
    };
    requestLiveRecoveryRef.current = requestLiveRecovery;
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') clearRecoveryTimer();
      else { completeGoLive(); recoverLive(); }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    const construct = () => {
      if (cancelled || constructed) return;
      constructed = true;
      dlog('yt:construct-begin', { videoId });
      void loadYouTubeIframeApi().then((YT) => {
        if (cancelled || !iframeRef.current) return;
        dlog('yt:api-ready');
        try {
          playerRef.current = new YT.Player(iframeRef.current, {
            events: {
              onReady: ({ target }) => {
                if (!isCurrentPlayer(target)) return;
                try {
                  // The media may have started before the SDK attached, with
                  // no later PLAYING event (including a manually started host).
                  const state = target.getPlayerState();
                  if (state === 1 || state === 3) setEmbedError(null);
                  if (state === 1) recordPlaying();
                  if (state === 3) {
                    if (playbackIntentRef.current !== 'pause') playbackIntentRef.current = 'play';
                    unconfirmedPlayRef.current = false;
                    cancelLiveRecoveryRef.current();
                  }
                  if (state === 2 && !unconfirmedPlayRef.current) {
                    playbackIntentRef.current = 'pause';
                    cancelLiveRecoveryRef.current();
                  }
                } catch { /* Preserve existing intent until a state event. */ }
                reportVideoInfo();
                if (onVideoInfoRef.current) {
                  for (const delay of VIDEO_INFO_RETRY_MS) infoTimers.push(window.setTimeout(reportVideoInfo, delay));
                }
                applyYtMute(playerRef.current, mutedRef.current);
                if (restoreVolumeRef.current != null) {
                  try { playerRef.current?.setVolume(restoreVolumeRef.current); } catch { /* SDK may not be ready. */ }
                }
                // Retry an activation still awaiting SDK confirmation. A
                // current-generation play/pause settles the request even if
                // READY arrives later; the unchanged prop must not replay it.
                if (autoPlayRef.current && !initialAutoPlay
                  && unconfirmedPlayRef.current && playbackIntentRef.current === 'play') {
                  try {
                    recordPlayRequest();
                    playerRef.current?.playVideo();
                  } catch {
                    // The native play control remains available if policy blocks it.
                  }
                }
                const parked = pendingSeekRef.current;
                if (parked != null) {
                  pendingSeekRef.current = null;
                  try {
                    recordPlayRequest();
                    playerRef.current?.seekTo(Math.max(0, parked), true);
                    playerRef.current?.playVideo();
                    dlog('yt:pending-seek-applied', { seconds: parked });
                  } catch {
                    // ignore — the viewer can still click the timestamp again
                  }
                }
                completeGoLive();
              },
              onAutoplayBlocked: ({ target }) => {
                if (!isCurrentPlayer(target)) return;
                waitingRecoveryRef.current.blocked = true;
                cancelRecovery();
              },
              onError: (e) => {
                if (!isCurrentPlayer(e.target)) return;
                dlog('yt:error', { videoId, code: e.data });
                setEmbedError({
                  videoId,
                  reloadNonce,
                  code: typeof e.data === 'number' ? e.data : -1,
                });
              },
              onStateChange: (e) => {
                if (!isCurrentPlayer(e.target)) return;
                reportVideoInfo();
                if (e.data === 1 || e.data === 3) {
                  setEmbedError(null);
                  if (e.data === 1) recordPlaying();
                  else {
                    if (playbackIntentRef.current !== 'pause') playbackIntentRef.current = 'play';
                    unconfirmedPlayRef.current = false;
                    waitingRecoveryRef.current.blocked = false;
                    if (pendingGoLiveRef.current) sourceGoLiveAllowedRef.current = false;
                  }
                  pendingGoLiveRef.current = false;
                  cancelRecovery();
                }
                if (e.data === 2) {
                  playbackIntentRef.current = 'pause';
                  unconfirmedPlayRef.current = false;
                  pendingGoLiveRef.current = false;
                  cancelRecovery();
                }
                if (pendingGoLiveRef.current) {
                  completeGoLive();
                  return; // The same ENDED must not also request a live-edge rejoin.
                }
                if (e.data !== 0) return; // 0 = ENDED
                recoveryPending = true;
                recoverLive();
              },
            },
          });
          dlog('yt:player-wrapped');
        } catch (err) {
          dlog('yt:player-wrap-error', { error: String(err) });
        }
      }).catch((err) => {
        dlog('yt:api-load-error', { error: String(err) });
      });
    };

    // YT.Player's postMessage handshake assumes the iframe document is far
    // enough along to receive messages. Wrapping a still-loading iframe drops
    // the handshake intermittently — playerRef.current ends up wired but
    // unable to receive commands, and autoplay may stall behind the missing
    // ready-event. Gating on the iframe's `load` event fixes the race; the
    // fallback timer covers the case where load already fired (cached embed)
    // before this listener attached.
    const onLoad = () => {
      dlog('yt:iframe-load');
      window.clearTimeout(fallback);
      iframe.removeEventListener('load', onLoad);
      construct();
    };
    iframe.addEventListener('load', onLoad);
    const fallback = window.setTimeout(() => {
      dlog('yt:iframe-load-fallback');
      iframe.removeEventListener('load', onLoad);
      construct();
    }, 2000);

    return () => {
      cancelled = true;
      cancelRecovery();
      if (cancelLiveRecoveryRef.current === cancelRecovery) cancelLiveRecoveryRef.current = () => {};
      if (requestLiveRecoveryRef.current === requestLiveRecovery) requestLiveRecoveryRef.current = () => {};
      unconfirmedPlayRef.current = false;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      iframe.removeEventListener('load', onLoad);
      window.clearTimeout(fallback);
      infoTimers.forEach((timer) => window.clearTimeout(timer));
      try {
        playerRef.current?.destroy();
      } catch {
        // ignore
      }
      playerRef.current = null;
      iframeRef.current = null;
      clearHost(host);
    };
    // Depend on reloadNonce directly: autoplaying multiview tiles keep the
    // same src on rejoin, as does the primary after its first recovery.
    // Recomputing an identical URL cannot trigger this effect on its own.
    // Recreating against the stable host (not a React-keyed iframe) is what
    // a live rejoin needs: a brand-new embed document AND a brand-new
    // YT.Player, without React trying to unmount a node YT already replaced.
  }, [initialAutoPlay, origin, reloadNonce, src, t, videoId, rebuildYouTube, reportVideoInfo, completeGoLive, recordPlayRequest, recordPlaying]);

  useEffect(() => {
    applyYtMute(playerRef.current, muted);
  }, [muted, muteEpoch]);

  // Entering multi-view must start the already-mounted primary YouTube
  // player. Keep autoplay out of `src` after mount: changing the iframe URL
  // in place would invalidate the existing YT.Player postMessage handshake.
  useEffect(() => {
    autoPlayRef.current = autoPlay;
    // Clearing a one-shot request (for example, leaving multiview) does not
    // pause media that is still playing. A new request may resume a pause.
    if (autoPlay) playbackIntentRef.current = 'play';
    if (!autoPlay || initialAutoPlay) return;
    try {
      recordPlayRequest();
      playerRef.current?.playVideo();
    } catch {
      // The native play control remains available if policy blocks it.
    }
  }, [autoPlay, initialAutoPlay, recordPlayRequest]);

  const controls = useMemo<PlayerControls>(
    () => ({
      toggle() {
        const p = playerRef.current;
        if (!p) return;
        try {
          // YT.PlayerState: PLAYING = 1, PAUSED = 2 (others: ended/buffering/cued)
          const state = p.getPlayerState();
          if (state === 1) {
            playbackIntentRef.current = 'pause';
            unconfirmedPlayRef.current = false;
            pendingGoLiveRef.current = false;
            cancelLiveRecoveryRef.current();
            p.pauseVideo();
          } else {
            recordPlayRequest();
            p.playVideo();
          }
        } catch {
          // Embed internals after teardown (JAVASCRIPT-NEXTJS-D) or a collected
          // Android WebView bridge (JAVASCRIPT-NEXTJS-A) must not take down the route.
        }
      },
      seekRelative(secs) {
        const p = playerRef.current;
        if (!p) return;
        try {
          const t = p.getCurrentTime();
          p.seekTo(Math.max(0, t + secs), true);
        } catch {
          // Handshake not ready, widget instance already gone, or the WebView bridge is gone.
        }
      },
      changeVolume(delta) {
        const p = playerRef.current;
        if (!p) return;
        try {
          if (p.isMuted()) {
            p.unMute();
            onMutedChangeRef.current?.(false);
          }
          const v = p.getVolume();
          p.setVolume(Math.max(0, Math.min(100, v + delta)));
        } catch {
          // Handshake not ready, widget instance already gone, or the WebView bridge is gone.
        }
      },
      toggleMute() {
        const cb = onMutedChangeRef.current;
        if (cb) {
          const next = !mutedRef.current;
          applyYtMute(playerRef.current, next);
          cb(next);
          return;
        }
        // Uncontrolled (single-player page): the `muted` prop is pinned, so
        // the player's own state is the only truth worth toggling against.
        const p = playerRef.current;
        if (!p) return;
        try {
          applyYtMute(p, !p.isMuted());
        } catch {
          // Handshake not ready, or the widget instance is already gone.
        }
      },
      toggleFullscreen() {
        toggleFullscreenOn(iframeRef.current);
      },
    }),
    [recordPlayRequest],
  );

  // Bridge chapter-list clicks (window CustomEvent) to the YT JS API. The
  // listener is mounted once per player instance and forwards a seekTo call
  // when the player is ready; events fired before the player wraps are
  // dropped, which matches user expectations (the player is not yet
  // interactive). Cleanup removes the listener on unmount.
  useEffect(() => {
    if (!trackPlayback) return;
    const onSeek = (e: Event) => {
      const detail = (e as CustomEvent<SeekEventDetail>).detail;
      if (!detail || typeof detail.seconds !== 'number') return;
      const target = Math.max(0, detail.seconds);
      recordPlayRequest();
      const p = playerRef.current;
      if (!p) {
        // Player not wrapped yet — park it; onReady applies it.
        pendingSeekRef.current = target;
        return;
      }
      try {
        p.seekTo(target, true);
        p.playVideo();
        pendingSeekRef.current = null;
      } catch {
        // Handshake not complete: the call threw before doing anything, so
        // park the target for onReady rather than dropping the click.
        pendingSeekRef.current = target;
      }
    };
    window.addEventListener(SEEK_EVENT, onSeek);
    return () => window.removeEventListener(SEEK_EVENT, onSeek);
  }, [trackPlayback, recordPlayRequest]);

  // Publish the current-time getter so the notes panel can stamp a position
  // on a new note without prop-drilling through the RSC boundary.
  useEffect(() => {
    if (!trackPlayback) return;
    return registerPlayerTimeGetter(() => {
      const p = playerRef.current;
      if (!p) return null;
      try {
        return p.getCurrentTime();
      } catch {
        return null;
      }
    });
  }, [trackPlayback]);

  // Same for total duration, which the watch-progress heartbeat stores so
  // /history can draw a progress bar. Live broadcasts report 0 here; the
  // registry treats that as "unknown" rather than a real duration.
  useEffect(() => {
    if (!trackPlayback) return;
    return registerPlayerDurationGetter(() => {
      const p = playerRef.current;
      if (!p) return null;
      try {
        return p.getDuration();
      } catch {
        return null;
      }
    });
  }, [trackPlayback]);

  if (!origin) {
    return <div className="h-full w-full bg-black" />;
  }

  return (
    <div className="ts-yt-player-wrap">
      <div ref={hostRef} className="h-full w-full bg-black" {...FIRST_PARTY_PLAYER_HOST_PROPS} />
      {activeEmbedError !== null && (
        <div className="ts-yt-error-card" role="alert">
          <div className="ts-yt-error-card__inner">
            <div className="ts-yt-error-card__title">{t('watch.ytErrorTitle')}</div>
            <p className="ts-yt-error-card__hint">{t('watch.ytErrorHint')}</p>
            <div className="ts-yt-error-card__actions">
              <a
                href={`https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`}
                target="_blank"
                rel="noopener noreferrer"
                className="ts-yt-error-card__primary"
              >
                {t('watch.ytErrorOpenYoutube')}
              </a>
              <button
                type="button"
                className="ts-yt-error-card__btn"
                onClick={rebuildYouTube}
              >
                {t('watch.ytErrorRetry')}
              </button>
              <button
                type="button"
                className="ts-yt-error-card__btn"
                data-action="dismiss"
                onClick={() => setEmbedError(null)}
              >
                {t('watch.ytErrorDismiss')}
              </button>
            </div>
          </div>
        </div>
      )}
      {enableKeyboard ? <KeyboardController controls={controls} /> : null}
    </div>
  );
}

/** Seconds → Twitch's `1h2m3s` embed time format. */
function twitchTimeParam(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${h}h${m}m${s}s`;
}

/**
 * How long after the page stops covering a Twitch player a pause from Twitch
 * still counts as the cover's: Twitch observes visibility on a one-second
 * delay, so a short open and close can be answered after the close.
 */
const TWITCH_COVER_PAUSE_GRACE_MS = 2000;
/** A Twitch pause this soon after the page's own pause request (k / Space) is the viewer's. */
const TWITCH_VIEWER_PAUSE_MS = 2000;

function TwitchKeyboardPlayer({
  videoId,
  channelHandle,
  autoPlay,
  onAutoplaySettled,
  covered,
  isEnded,
  startSeconds,
  status,
  muted,
  muteEpoch,
  onMutedChange,
  enableKeyboard,
  trackPlayback,
}: {
  videoId: string;
  channelHandle: string | null;
  autoPlay: boolean;
  onAutoplaySettled?: () => void;
  covered: boolean;
  isEnded: boolean;
  startSeconds?: number | null;
  status: StreamStatus;
  muted: boolean;
  muteEpoch: number;
  onMutedChange?: (muted: boolean) => void;
  enableKeyboard: boolean;
  trackPlayback: boolean;
}) {
  const { t } = useI18n();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const playerRef = useRef<TwitchPlayerInstance | null>(null);
  const [initialAutoPlay] = useState(autoPlay);
  const autoPlayRef = useRef(autoPlay);
  const isPlayingRef = useRef(false);
  // Twitch pauses a player the page started while anything covers it (the
  // docked multi-view picker) and never resumes it. Such a pause is undone
  // once the cover is gone; a pause the viewer made is not.
  const coveredRef = useRef(covered);
  const uncoveredAtRef = useRef(Number.NEGATIVE_INFINITY);
  const viewerPauseAtRef = useRef(Number.NEGATIVE_INFINITY);
  const resumeAfterCoverRef = useRef(false);
  const cancelResumeRef = useRef<(() => void) | null>(null);
  useEffect(() => registerUsagePlayer(() => ({
    position: playerRef.current?.getCurrentTime() ?? null,
    playing: isPlayingRef.current,
  })), [videoId]);
  const onAutoplaySettledRef = useRef(onAutoplaySettled);
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const onMutedChangeRef = useRef(onMutedChange);
  onMutedChangeRef.current = onMutedChange;
  useEffect(() => {
    onAutoplaySettledRef.current = onAutoplaySettled;
  }, [onAutoplaySettled]);

  /**
   * Asks Twitch to play until it starts. Its visibility observer updates on
   * a one-second delay and rejects play() until it sees the player
   * uncovered, so the request is retried after that delay. Keeping the
   * existing player preserves live/VOD position and avoids leaking SDK
   * instances (Twitch.Player exposes no destroy method). A start request
   * applies the `muted` prop first; a resume keeps the player's own audio,
   * which the viewer may have changed without the prop knowing (`m` on a
   * single-view player, or Twitch's own mute button). Returns a cancel.
   */
  const requestPlayUntilStarted = useCallback((wanted: () => boolean, reason: string, keepAudio = false) => {
    const requestPlay = (label: string) => {
      const p = playerRef.current;
      if (!p || !wanted() || isPlayingRef.current) return;
      if (!keepAudio) applyTwitchMute(p, mutedRef.current);
      try {
        dlog('twitch:play-request', { reason: label, muted: mutedRef.current });
        p.play();
      } catch {
        // The native play control remains available if policy blocks it.
      }
    };
    requestPlay(reason);
    const timers = [1100, 2100].map((ms) => window.setTimeout(() => requestPlay(`${reason}+${ms}ms`), ms));
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, []);

  const resumeAfterCover = useCallback(() => {
    cancelResumeRef.current?.();
    cancelResumeRef.current = requestPlayUntilStarted(() => resumeAfterCoverRef.current, 'uncovered', true);
  }, [requestPlayUntilStarted]);

  const forgetCoverPause = useCallback(() => {
    resumeAfterCoverRef.current = false;
    cancelResumeRef.current?.();
    cancelResumeRef.current = null;
  }, []);

  useEffect(() => {
    const wasCovered = coveredRef.current;
    coveredRef.current = covered;
    if (covered) {
      // Twitch refuses play() while covered; a pending resume waits for the next uncover.
      cancelResumeRef.current?.();
      cancelResumeRef.current = null;
      return;
    }
    if (!wasCovered) return;
    uncoveredAtRef.current = performance.now();
    if (resumeAfterCoverRef.current) resumeAfterCover();
  }, [covered, resumeAfterCover]);

  useEffect(() => () => cancelResumeRef.current?.(), []);

  // Seek target that arrived before playback started. Twitch's seek() on a
  // player that isn't playing yet returns cleanly and leaves the playhead at
  // ~0 (the READY no-op gotcha), so the target is parked and applied on the
  // first PLAY event instead of being silently lost.
  const pendingSeekRef = useRef<number | null>(null);
  const [parent, setParent] = useState<string | null>(null);
  // Held in a ref, not a dependency: the mount effect below tears down and
  // rebuilds the whole Twitch player when its deps change, and the resume
  // point arriving a beat after mount must not cause that.
  const startSecondsRef = useRef<number | null>(startSeconds ?? null);
  startSecondsRef.current = startSeconds ?? null;
  const awaitingGoLiveRef = useRef(status === 'scheduled');
  const [goLiveNonce, setGoLiveNonce] = useState(0);

  useEffect(() => {
    setParent(window.location.hostname);
  }, []);

  useEffect(() => {
    const onStatus = (e: Event) => {
      const detail = (e as CustomEvent<StreamStatusEventDetail>).detail;
      if (!detail || detail.platform !== 'twitch' || detail.videoId !== videoId) return;
      if (detail.status === 'ended') {
        awaitingGoLiveRef.current = false;
        return;
      }
      if (
        detail.status === 'live' &&
        shouldRebuildEmbedOnGoLive(awaitingGoLiveRef.current ? 'scheduled' : 'live', 'live')
      ) {
        awaitingGoLiveRef.current = false;
        setGoLiveNonce((n) => n + 1);
      }
    };
    window.addEventListener(STREAM_STATUS_EVENT, onStatus);
    return () => window.removeEventListener(STREAM_STATUS_EVENT, onStatus);
  }, [videoId]);

  useEffect(() => {
    if (!parent || !containerRef.current) return;
    let cancelled = false;
    const playRetryTimers: number[] = [];
    // Twitch.Player wants a stable container *id* (not an element ref). Stamp
    // one on the div before initializing.
    const container = containerRef.current;
    if (!container.id) {
      container.id = `twitch-player-${Math.random().toString(36).slice(2, 10)}`;
    }
    void loadTwitchApi().then((Twitch) => {
      if (cancelled || !Twitch) return;
      try {
        const opts: Record<string, unknown> = {
          parent: [parent],
          autoplay: initialAutoPlay || goLiveNonce > 0,
          muted: mutedRef.current,
          width: '100%',
          height: '100%',
        };
        // Ended VODs must be addressed by video id; ?channel= would surface
        // the channel's live state instead of the archive.
        if (isEnded) opts.video = videoId;
        else if (channelHandle) opts.channel = channelHandle;
        else opts.video = videoId;
        // Resume, archives only — seeking a live broadcast either no-ops (no
        // DVR) or drops the viewer off the live edge.
        //
        // This goes through the embed's own `time` option rather than a
        // `seek()` on the READY event, which is what it looked like it should
        // be: READY fires well before the VOD can accept a seek, so the call
        // succeeds, returns no error, and leaves the playhead at 0. Measured
        // at 0.01s after a seek(600). `time` is applied by the player as it
        // loads, so there is no race to lose — the same reason YouTube resume
        // rides on the embed's `start` param. Format is Twitch's own
        // '1h2m3s'; it does not accept a plain number.
        const startAt = startSecondsRef.current;
        if (isEnded && startAt != null && startAt > 0) {
          opts.time = twitchTimeParam(startAt);
        }
        const p = new Twitch.Player(container.id, opts);
        playerRef.current = p;
        const settleAutoplay = () => {
          if (!cancelled) onAutoplaySettledRef.current?.();
        };
        const requestPlay = (reason: string) => {
          if (cancelled || !autoPlayRef.current || isPlayingRef.current) return;
          applyTwitchMute(p, mutedRef.current);
          try {
            dlog('twitch:play-request', { reason, muted: mutedRef.current });
            p.play();
          } catch {
            // The native play control remains available if policy blocks it.
          }
        };
        p.addEventListener(Twitch.Player.READY, () => {
          dlog('twitch:ready', { autoPlay: autoPlayRef.current, muted: mutedRef.current });
          applyTwitchMute(p, mutedRef.current);
          // Covers multi-view activation while the Twitch SDK was still
          // loading. Initial autoplay is already carried by the embed option.
          if (autoPlayRef.current && !initialAutoPlay) {
            requestPlay('ready');
          }
          // READY can arrive before Twitch's live media pipeline accepts a
          // play command. Retry briefly while the request is still active;
          // PLAY cancels these implicitly through isPlayingRef.
          if (autoPlayRef.current) {
            playRetryTimers.push(window.setTimeout(() => requestPlay('ready+500ms'), 500));
            playRetryTimers.push(window.setTimeout(() => requestPlay('ready+1500ms'), 1500));
          }
        });
        p.addEventListener(Twitch.Player.ONLINE, () => requestPlay('online'));
        const started = () => {
          isPlayingRef.current = true;
          // Playing again retires an earlier k / Space pause: a pause after
          // this is not that one.
          viewerPauseAtRef.current = Number.NEGATIVE_INFINITY;
          forgetCoverPause();
          settleAutoplay();
        };
        p.addEventListener(Twitch.Player.PLAY, () => {
          dlog('twitch:play');
          started();
          // Apply a seek that was parked while the player couldn't accept
          // one. Clear BEFORE seeking so a later pause→play can't jump the
          // viewer back to a stale target.
          const parked = pendingSeekRef.current;
          if (parked != null) {
            pendingSeekRef.current = null;
            try {
              p.seek(Math.max(0, parked));
            } catch {
              // ignore — live stream without DVR
            }
          }
        });
        p.addEventListener(Twitch.Player.PLAYING, () => {
          dlog('twitch:playing');
          started();
        });
        p.addEventListener(Twitch.Player.PLAYBACK_BLOCKED, () => {
          dlog('twitch:playback-blocked', { muted: mutedRef.current });
          isPlayingRef.current = false;
        });
        p.addEventListener(Twitch.Player.PAUSE, () => {
          const wasPlaying = isPlayingRef.current;
          isPlayingRef.current = false;
          settleAutoplay();
          // The viewer's own pause: k / Space just now, or a click on the
          // player's own controls, which moves focus into its frame. The page
          // cannot cover a player while focus is in it: opening the picker
          // takes a click on the page.
          const now = performance.now();
          if (now - viewerPauseAtRef.current < TWITCH_VIEWER_PAUSE_MS || container.contains(document.activeElement)) {
            dlog('twitch:pause', { by: 'viewer' });
            forgetCoverPause();
            return;
          }
          const underCover = coveredRef.current || now - uncoveredAtRef.current < TWITCH_COVER_PAUSE_GRACE_MS;
          dlog('twitch:pause', { by: underCover && wasPlaying ? 'cover' : 'unknown' });
          if (!underCover || !wasPlaying) return;
          resumeAfterCoverRef.current = true;
          if (!coveredRef.current) resumeAfterCover();
        });
        p.addEventListener(Twitch.Player.ENDED, () => {
          isPlayingRef.current = false;
          forgetCoverPause();
        });
      } catch {
        // ignore
      }
    });
    return () => {
      cancelled = true;
      for (const timer of playRetryTimers) window.clearTimeout(timer);
      // A pause the old player took under the picker is not the new one's.
      forgetCoverPause();
      // Twitch.Player has no destroy() — clear the container so a fresh
      // instance can mount on next videoId change. `clearHost` will not
      // throw if Twitch already moved a child (JAVASCRIPT-NEXTJS-4).
      clearHost(container);
      playerRef.current = null;
    };
  }, [
    parent,
    videoId,
    channelHandle,
    isEnded,
    goLiveNonce,
    initialAutoPlay,
    forgetCoverPause,
    resumeAfterCover,
  ]);

  useEffect(() => {
    applyTwitchMute(playerRef.current, muted);
  }, [muted, muteEpoch]);

  // A multi-view picker can overlap the iframe while the selection is being
  // edited, so a new request waits out Twitch's delayed visibility check.
  useEffect(() => {
    const wasRequested = autoPlayRef.current;
    autoPlayRef.current = autoPlay;
    if (!autoPlay || wasRequested || isPlayingRef.current) return;
    return requestPlayUntilStarted(() => autoPlayRef.current, 'autoplay-change');
  }, [autoPlay, requestPlayUntilStarted]);

  // Bridge the shared seek bus (chapter list, note timestamps, chat
  // highlights) into the Twitch player. This used to be YouTube-only, which
  // is why clicking a timestamp on a Twitch archive silently did nothing.
  useEffect(() => {
    if (!trackPlayback) return;
    const onSeek = (e: Event) => {
      const detail = (e as CustomEvent<SeekEventDetail>).detail;
      if (!detail || typeof detail.seconds !== 'number') return;
      const target = Math.max(0, detail.seconds);
      const p = playerRef.current;
      if (!p || !isPlayingRef.current) {
        // Not mounted, or mounted but not yet playing: a direct seek() would
        // silently no-op, so park the target for the PLAY handler. Still try
        // to start playback below when the player exists.
        pendingSeekRef.current = target;
      } else {
        pendingSeekRef.current = null;
      }
      if (!p) return;
      try {
        p.seek(target);
        p.play();
      } catch {
        // ignore: live stream without DVR
      }
    };
    window.addEventListener(SEEK_EVENT, onSeek);
    return () => window.removeEventListener(SEEK_EVENT, onSeek);
  }, [trackPlayback]);

  // Publish position and duration on the same single-publisher registries the
  // YouTube player uses, so the notes panel and the watch-progress heartbeat
  // work identically on both platforms.
  useEffect(() => {
    if (!trackPlayback) return;
    return registerPlayerTimeGetter(() => {
      const p = playerRef.current;
      if (!p) return null;
      try {
        return p.getCurrentTime();
      } catch {
        return null;
      }
    });
  }, [trackPlayback]);

  useEffect(() => {
    if (!trackPlayback) return;
    return registerPlayerDurationGetter(() => {
      const p = playerRef.current;
      if (!p) return null;
      try {
        return p.getDuration();
      } catch {
        return null;
      }
    });
  }, [trackPlayback]);

  const controls = useMemo<PlayerControls>(
    () => ({
      toggle() {
        const p = playerRef.current;
        if (!p) return;
        try {
          if (isPlayingRef.current) {
            viewerPauseAtRef.current = performance.now();
            p.pause();
          } else p.play();
        } catch {
          // Android WebView may have already collected the Java postMessage bridge.
        }
      },
      seekRelative(secs) {
        const p = playerRef.current;
        if (!p) return;
        try {
          const t = p.getCurrentTime();
          p.seek(Math.max(0, t + secs));
        } catch {
          // Live streams without DVR ignore seek.
        }
      },
      changeVolume(delta) {
        const p = playerRef.current;
        if (!p) return;
        try {
          if (p.getMuted()) {
            p.setMuted(false);
            onMutedChangeRef.current?.(false);
          }
          const v = p.getVolume();
          // Twitch volume is 0-1; convert from the 0-100 delta we get from the keyboard handler.
          p.setVolume(Math.max(0, Math.min(1, v + delta / 100)));
        } catch {
          // Handshake not ready, or the WebView bridge is gone.
        }
      },
      toggleMute() {
        const cb = onMutedChangeRef.current;
        if (cb) {
          const next = !mutedRef.current;
          applyTwitchMute(playerRef.current, next);
          cb(next);
          return;
        }
        // Uncontrolled (single-player page): the `muted` prop is pinned, so
        // the player's own state is the only truth worth toggling against.
        const p = playerRef.current;
        if (!p) return;
        applyTwitchMute(p, !p.getMuted());
      },
      toggleFullscreen() {
        // Twitch.Player has no getIframe(); the script injects one inside the container.
        const iframe = containerRef.current?.querySelector('iframe');
        toggleFullscreenOn(iframe ?? containerRef.current);
      },
    }),
    [],
  );

  if (!parent) {
    return <div className="grid h-full w-full place-items-center text-sm text-white/60">{t('watch.loadingPlayer')}</div>;
  }
  return (
    <>
      <div ref={containerRef} className="h-full w-full" />
      {enableKeyboard ? <KeyboardController controls={controls} /> : null}
    </>
  );
}

function toggleFullscreenOn(el: Element | null) {
  if (!el) return;
  if (document.fullscreenElement) {
    void document.exitFullscreen?.();
  } else {
    void (el as HTMLElement).requestFullscreen?.();
  }
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  return false;
}

function KeyboardController({ controls }: { controls: PlayerControls }) {
  const controlsRef = useRef(controls);
  useEffect(() => {
    controlsRef.current = controls;
  }, [controls]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Ignore modifier-shortcuts so we don't shadow browser/system keys
      // (Cmd+R reload, Ctrl+L address bar, etc).
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isEditableTarget(e.target)) return;
      const c = controlsRef.current;
      switch (e.key) {
        case ' ':
        case 'k':
        case 'K':
          c.toggle();
          break;
        case 'ArrowLeft':
          c.seekRelative(-5);
          break;
        case 'ArrowRight':
          c.seekRelative(5);
          break;
        case 'j':
        case 'J':
          c.seekRelative(-10);
          break;
        case 'l':
        case 'L':
          c.seekRelative(10);
          break;
        case 'ArrowUp':
          c.changeVolume(5);
          break;
        case 'ArrowDown':
          c.changeVolume(-5);
          break;
        case 'm':
        case 'M':
          c.toggleMute();
          break;
        case 'f':
        case 'F':
          c.toggleFullscreen();
          break;
        default:
          return;
      }
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return null;
}
