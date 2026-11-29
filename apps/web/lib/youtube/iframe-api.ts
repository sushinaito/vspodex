/** Shared official YouTube API loader. Watch and music share one script. */
export interface YouTubeIframePlayer {
  playVideo(): void;
  pauseVideo(): void;
  getPlayerState(): number;
  getCurrentTime(): number;
  getDuration(): number;
  seekTo(seconds: number, allowSeekAhead: boolean): void;
  mute(): void;
  unMute(): void;
  isMuted(): boolean;
  setVolume(v: number): void;
  getVolume(): number;
  getIframe(): HTMLIFrameElement;
  destroy(): void;
  loadVideoById(videoIdOrOptions: string | { videoId: string; startSeconds?: number }): void;
  cueVideoById?(videoIdOrOptions: string | { videoId: string; startSeconds?: number }): void;
  stopVideo?(): void;
  getVideoData?(): { video_id?: string; videoId?: string; title?: string; author?: string; isLive?: boolean };
  getVideoUrl?(): string;
}
export interface YouTubePlayerConstructorOptions {
  width?: string | number;
  height?: string | number;
  videoId?: string;
  host?: string;
  playerVars?: Record<string, unknown>;
  events?: {
    onReady?: (event: { target: YouTubeIframePlayer; data?: number }) => void;
    onStateChange?: (event: { target: YouTubeIframePlayer; data: number }) => void;
    onError?: (event: { target: YouTubeIframePlayer; data: number }) => void;
    onAutoplayBlocked?: (event: { target: YouTubeIframePlayer }) => void;
    /** Not in the documented API, but sent by the player whenever its volume or mute state changes. */
    onVolumeChange?: (event: { target: YouTubeIframePlayer; data?: { volume?: number; muted?: boolean } }) => void;
  };
}
export interface YouTubeNamespace {
  Player: new (el: HTMLElement | string, opts?: YouTubePlayerConstructorOptions) => YouTubeIframePlayer;
  PlayerState?: { PLAYING: number; PAUSED: number };
}
declare global {
  interface Window {
    YT?: YouTubeNamespace;
    onYouTubeIframeAPIReady?: () => void;
    __tsYouTubeIframeApiPromise?: Promise<YouTubeNamespace>;
  }
}
const YOUTUBE_IFRAME_API_SRC = 'https://www.youtube.com/iframe_api';
const YOUTUBE_EMBED_ORIGINS = new Set(['https://www.youtube-nocookie.com', 'https://www.youtube.com']);
export function isYouTubeOrigin(origin: string): boolean { return YOUTUBE_EMBED_ORIGINS.has(origin); }

export function loadYouTubeIframeApi(): Promise<YouTubeNamespace> {
  if (typeof window === 'undefined') return Promise.reject(new Error('YouTube IFrame API is client-only'));
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (window.__tsYouTubeIframeApiPromise) return window.__tsYouTubeIframeApiPromise;
  let resolve!: (yt: YouTubeNamespace) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<YouTubeNamespace>((res, rej) => { resolve = res; reject = rej; });
  window.__tsYouTubeIframeApiPromise = promise;
  const previousCallback = window.onYouTubeIframeAPIReady;
  let script = document.querySelector<HTMLScriptElement>(`script[src="${YOUTUBE_IFRAME_API_SRC}"]`);
  let settled = false;
  const cleanup = () => {
    window.clearTimeout(timeout); window.clearInterval(poll);
    script?.removeEventListener('error', onError);
    if (window.onYouTubeIframeAPIReady === onReady) window.onYouTubeIframeAPIReady = previousCallback;
  };
  const fail = (error: Error) => {
    if (settled) return;
    settled = true; cleanup();
    // Remove BOTH an existing failed script and one created by this call.
    // Leaving our own failed tag behind stranded every subsequent retry.
    script?.remove();
    if (window.__tsYouTubeIframeApiPromise === promise) window.__tsYouTubeIframeApiPromise = undefined;
    reject(error);
  };
  const finish = () => {
    if (settled) return;
    if (!window.YT?.Player) { fail(new Error('YouTube IFrame API loaded without Player')); return; }
    settled = true; cleanup(); resolve(window.YT);
  };
  function onError() { fail(new Error('Failed to load YouTube IFrame API')); }
  function onReady() {
    // Another integration's callback cannot strand this shared promise.
    try { previousCallback?.(); } catch { /* An unrelated callback must not break either player. */ }
    finish();
  }
  window.onYouTubeIframeAPIReady = onReady;
  const timeout = window.setTimeout(() => fail(new Error('YouTube IFrame API did not load')), 20_000);
  const poll = window.setInterval(() => { if (window.YT?.Player) finish(); }, 100);
  if (!script) {
    script = document.createElement('script');
    script.src = YOUTUBE_IFRAME_API_SRC; script.async = true;
    script.addEventListener('error', onError, { once: true });
    document.head.appendChild(script);
  } else script.addEventListener('error', onError, { once: true });
  return promise;
}

export function callYouTubePlayer(
  player: YouTubeIframePlayer | null | undefined,
  method: keyof YouTubeIframePlayer,
  ...args: unknown[]
): boolean {
  const fn = player?.[method];
  if (typeof fn !== 'function') return false;
  try { (fn as (...nextArgs: unknown[]) => void).apply(player, args); return true; }
  catch { return false; }
}
/** Legacy/watch command helper. Music deliberately uses only the official port. */
export function postYouTubeCommand(iframe: HTMLIFrameElement | null, func: string, args: unknown[] = []) {
  const target = iframe?.contentWindow;
  if (!target) return;
  try { target.postMessage(JSON.stringify({ event: 'command', func, args }), '*'); }
  catch { /* The frame may already be detaching. */ }
}
export function parseYouTubeEvent(data: unknown): { event?: string; info?: unknown } | null {
  if (typeof data === 'string') {
    try { const parsed = JSON.parse(data); return typeof parsed === 'object' && parsed !== null ? parsed : null; }
    catch { return null; }
  }
  return typeof data === 'object' && data !== null ? data : null;
}
