/**
 * Options shared by all three Sentry runtimes (browser, Node server, edge).
 *
 * The file layout around this module follows Sentry's official Next.js
 * reference — `instrumentation-client.ts`, `sentry.server.config.ts`,
 * `sentry.edge.config.ts`, and an `instrumentation.ts` that dynamically
 * imports the latter two. This module exists only so the project-specific
 * parts below live in one place instead of three.
 *
 * Two of those parts are budget decisions, and both are load-bearing here:
 *
 * 1. Sentry's free tier allows 5K errors/month. This project's worst known
 *    failure mode — post-deploy chunk skew (see lib/stale-bundle.ts) — makes
 *    EVERY SPA navigation in an already-open tab throw, so one incident could
 *    spend the month in an evening and leave us blind for the following four
 *    weeks. Hence the per-runtime event cap below, plus the stale-bundle drop
 *    in instrumentation-client.ts.
 *
 * 2. Vercel Fluid CPU is already over budget (agent-context entry
 *    `vercel_fluid_cpu_overage_timeline`). That is why `tunnelRoute` is NOT
 *    set in next.config.mjs even though Sentry's reference recommends it:
 *    tunnelling proxies every browser error report through a Vercel function
 *    and bills us CPU for our own telemetry.
 */

/**
 * The browser needs a NEXT_PUBLIC_ DSN (it is inlined into the client bundle);
 * server and edge read the non-public one. Falling back to the public value
 * keeps a single-variable setup working, since a DSN is not a secret — it is
 * write-only and world-readable in any browser bundle.
 */
export const CLIENT_DSN = process.env.NEXT_PUBLIC_SENTRY_DSN ?? '';
export const SERVER_DSN = process.env.SENTRY_DSN ?? process.env.NEXT_PUBLIC_SENTRY_DSN ?? '';

/**
 * Tag every event with the deployment that produced it. Not cosmetic: asking
 * "which deploy served this client" is the first step in diagnosing chunk
 * skew, and without a release tag that question costs a manual asset-hash diff.
 */
const release =
  process.env.NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA ?? process.env.VERCEL_GIT_COMMIT_SHA ?? undefined;

const environment =
  process.env.NEXT_PUBLIC_VERCEL_ENV ?? process.env.VERCEL_ENV ?? process.env.NODE_ENV;

/**
 * Sentry's reference default: full sampling in development, 10% in production.
 * Lower this first if the free tier's span allowance runs short — errors are
 * the signal we actually came for; traces are the nice-to-have.
 */
export const tracesSampleRate = process.env.NODE_ENV === 'development' ? 1.0 : 0.1;

/**
 * Ration events per runtime instance: a browser tab gets `limit` reports per
 * page load, a server instance `limit` per cold start. Error storms here are
 * correlated — the 200th copy of one fault teaches nothing the 5th did not —
 * so truncating them protects the quota that lets us see the NEXT incident.
 */
export function makeEventCap(limit: number) {
  let sent = 0;
  return () => {
    sent += 1;
    return sent <= limit;
  };
}

/**
 * An absent DSN leaves Sentry fully inert, which is the default state: this
 * wiring can ship to staging and production before a Sentry account exists and
 * switches on the moment the DSN env var is set. A monitoring tool must never
 * be able to take down the app it monitors.
 */
export const commonOptions = {
  release,
  environment,
  tracesSampleRate,
  // Breadcrumbs are the cheap half of a report and carry the navigation trail
  // that makes a client crash reproducible.
  maxBreadcrumbs: 30,
  // `dataCollection` is deliberately omitted. Passing the object at all — even
  // empty — flips unset categories to permissive defaults, which would start
  // sending user info and HTTP bodies. Omitting it keeps the SDK's
  // conservative behaviour (sendDefaultPii: false).
} as const;

/**
 * Exhausted handshake timeouts after the driver already retried once.
 * postgres.js names them `write CONNECT_TIMEOUT host:port`. Drizzle 0.45
 * then wraps that as `Failed query: <sql>` (Sentry JAVASCRIPT-NEXTJS-7
 * on `streamSelect`); the stall id is on `cause`. A stall episode is
 * dozens-to-hundreds of copies — enough to spend the shared 5K/month
 * org quota. Remaining copies still log as `[db] handshake error —
 * retrying once` / `[cachedQuery] connection error` in Vercel logs.
 *
 * Only pre-dispatch handshake identifiers are sampled. Post-connect
 * CONNECTION_CLOSED / ECONNRESET stay in Sentry — they are not retried
 * and may indicate a real outage. A drizzle wrap of a real SQL error
 * (constraint, missing column) is not a stall.
 *
 * Kept here (not imported from @tsukimi/db) so Sentry's instrumentation
 * init does not pull Drizzle into the server/edge bootstrap graph.
 */
const HANDSHAKE_TIMEOUT = /CONNECT_TIMEOUT|EAUTHTIMEOUT/;

export type SentryStackFrame = {
  filename?: string;
  abs_path?: string;
  function?: string;
};

export type SentryFilterEvent = {
  exception?: {
    values?: Array<
      | {
          value?: string;
          type?: string;
          stacktrace?: { frames?: SentryStackFrame[] };
        }
      | undefined
    >;
  };
  message?: string;
  culprit?: string;
};

/**
 * Drizzle 0.45 wraps postgres.js failures as `DrizzleQueryError`
 * (`Failed query: <sql>`), with the driver error on `cause`. Sentry then
 * groups the wrapper SQL as JAVASCRIPT-NEXTJS-7 instead of the
 * CONNECT_TIMEOUT cause (JAVASCRIPT-NEXTJS-5). Walk wrapper + cause and
 * every `exception.values` entry so the stall sampler still matches.
 */
// Keep aligned with packages/db/src/connection-errors.ts without importing the DB graph.
function walkErrorChain(err: unknown): object[] {
  const out: object[] = [];
  let current: unknown = err;
  for (let depth = 0; depth < 4 && typeof current === 'object' && current != null; depth++) {
    if (out.includes(current)) break;
    out.push(current);
    current = (current as { cause?: unknown }).cause;
  }
  return out;
}

function exceptionHaystack(
  event: SentryFilterEvent,
  hint?: { originalException?: unknown },
): { orig: object | null; nodes: object[]; text: string } {
  const nodes = walkErrorChain(hint?.originalException);
  const valueParts = (event.exception?.values ?? []).flatMap((v) => [v?.type ?? '', v?.value ?? '']);
  const nodeParts = nodes.flatMap((node) => {
    const e = node as { name?: unknown; message?: unknown; code?: unknown; errno?: unknown };
    return [e.name, e.message, e.code, e.errno].map((part) => (typeof part === 'string' ? part : ''));
  });
  return {
    orig: nodes[0] ?? null,
    nodes,
    text: `${valueParts.join(' ')} ${event.message ?? ''} ${nodeParts.join(' ')}`,
  };
}

function nodeMatchesHandshake(node: object): boolean {
  const e = node as { code?: unknown; errno?: unknown; message?: unknown };
  if (typeof e.code === 'string' && HANDSHAKE_TIMEOUT.test(e.code)) return true;
  if (typeof e.errno === 'string' && HANDSHAKE_TIMEOUT.test(e.errno)) return true;
  return typeof e.message === 'string' && HANDSHAKE_TIMEOUT.test(e.message);
}

export function isHandshakeTimeoutEvent(
  event: SentryFilterEvent,
  hint?: { originalException?: unknown },
): boolean {
  const { nodes, text } = exceptionHaystack(event, hint);
  if (nodes.some(nodeMatchesHandshake)) return true;
  return HANDSHAKE_TIMEOUT.test(text);
}

/**
 * Watch required-read containment from `_required-deadline.ts`. An 8s reject
 * is the designed substitute for a 40s Vercel kill: the viewer gets the
 * retryable route error screen, and `[watch:required]` still lands in
 * runtime logs. Capturing even a sampled copy reopens Sentry
 * JAVASCRIPT-NEXTJS-6 on every new serverless isolate (Hobby functions
 * do not share the per-isolate cap). Always drop it. Do not import the
 * Error class here — Sentry init must stay out of the watch/DB graph.
 */
const WATCH_READ_TIMEOUT = /WatchReadTimeoutError|Watch \S+ lookup exceeded \d+ms/;

export function isWatchReadTimeoutEvent(
  event: SentryFilterEvent,
  hint?: { originalException?: unknown },
): boolean {
  const { nodes, text } = exceptionHaystack(event, hint);
  if (
    nodes.some((node) => {
      const name = (node as { name?: unknown }).name;
      return name === 'WatchReadTimeoutError';
    })
  ) {
    return true;
  }
  return WATCH_READ_TIMEOUT.test(text);
}

/**
 * Browser-extension messaging. `Invalid call to runtime.sendMessage(). Tab
 * not found.` is WebKit's wording (WebExtensionUtilities.cpp formats
 * `Invalid call to <api>. <Reason>.`; the runtime API reports `tab not
 * found`), so it comes from a Safari Web Extension whose content script
 * messaged a tab that had already navigated or closed. The one Sentry event
 * (JAVASCRIPT-NEXTJS-H, 2026-09-13) was Mobile Safari on iPhone with no
 * stack frames. Chrome phrases its equivalents differently
 * (`Extension context invalidated`). This app has no `runtime.sendMessage`
 * usage — the service worker is cache-first fetch only. Not the Render
 * worker. Always drop: leftover copies spend the shared 5K/month org quota.
 *
 * `ignoreErrors` only matches message/type strings, so the old
 * `/^chrome-extension:\/\//` entries there never matched anything.
 * `denyUrls` is the stack-URL slot; the predicate covers frame-less events
 * like this one.
 */
export const CLIENT_EXTENSION_DENY_URLS: readonly RegExp[] = [
  /^chrome-extension:\/\//i,
  /^moz-extension:\/\//i,
  /^safari-web-extension:\/\//i,
  /^safari-extension:\/\//i,
];

const EXTENSION_RUNTIME_MESSAGE =
  /Invalid call to runtime\.sendMessage\(\)\. Tab not found|runtime\.sendMessage\(\)[\s\S]{0,40}Tab not found|Extension context invalidated/i;

export function isBrowserExtensionRuntimeEvent(
  event: SentryFilterEvent,
  hint?: { originalException?: unknown },
): boolean {
  const { orig, text } = exceptionHaystack(event, hint);
  if (
    orig &&
    'message' in orig &&
    typeof orig.message === 'string' &&
    EXTENSION_RUNTIME_MESSAGE.test(orig.message)
  ) {
    return true;
  }
  return EXTENSION_RUNTIME_MESSAGE.test(text);
}

/**
 * Next.js 16.3 Node RSC path reports a client disconnect (navigation, tab
 * close, isolate kill) to `onRequestError` as a generic
 * `Error("The destination stream closed early.")`. React's pipeable
 * destination close handler emits that wording when the Node response is
 * destroyed without an `AbortError` / `ResponseAborted` reason
 * (vercel/next.js#96704). It is expected request lifecycle, not a render
 * bug, and it is not postgres.js `CONNECTION_CLOSED`.
 *
 * Always drop it. Sampling would reopen the Sentry issue the same way
 * WatchReadTimeoutError did after #1037. Upstream #96715, in Next 16.4,
 * stops reporting client-aborted RSC streams; keep this filter as the guard
 * in case another path still reports the wording.
 */
const DESTINATION_STREAM_CLOSED_EARLY = /^The destination stream closed early\.$/;

function isDestinationStreamClosedEarlyMessage(value: unknown): boolean {
  return typeof value === 'string' && DESTINATION_STREAM_CLOSED_EARLY.test(value.trim());
}

export function isDestinationStreamClosedEarlyError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 3 && typeof current === 'object' && current != null; depth++) {
    const e = current as { message?: unknown; cause?: unknown };
    if (isDestinationStreamClosedEarlyMessage(e.message)) return true;
    current = e.cause;
  }
  return false;
}

export function isDestinationStreamClosedEarlyEvent(
  event: SentryFilterEvent,
  hint?: { originalException?: unknown },
): boolean {
  if (isDestinationStreamClosedEarlyError(hint?.originalException)) return true;
  if (isDestinationStreamClosedEarlyMessage(event.message)) return true;
  for (const value of event.exception?.values ?? []) {
    if (isDestinationStreamClosedEarlyMessage(value?.value)) return true;
  }
  return false;
}

/**
 * React Flight's exact abort when an RSC stream ends before every chunk
 * resolves (`close()` in react-client and react-server). Sentry groups this
 * as `Error: Connection closed.` (JAVASCRIPT-NEXTJS-8). Typical causes:
 * the viewer navigated away mid-stream, a Vercel isolate was killed, or a
 * pooler stall truncated the payload. It is not postgres.js
 * `write CONNECTION_CLOSED host:port` — that post-connect driver error
 * still belongs in Sentry.
 *
 * Always drop: sampling per isolate still reopens the issue, the same way
 * WatchReadTimeoutError did after #1037. The viewer-facing recovery is one
 * hard reload from the error boundary (`useStaleBundleReload`).
 */
const RSC_CONNECTION_CLOSED = /^(?:Error:\s*)?Connection closed\.?$/;

function isRscConnectionClosedMessage(value: unknown): boolean {
  return typeof value === 'string' && RSC_CONNECTION_CLOSED.test(value.trim());
}

export function isRscConnectionClosedError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 3 && typeof current === 'object' && current != null; depth++) {
    const e = current as { message?: unknown; name?: unknown; cause?: unknown };
    if (isRscConnectionClosedMessage(e.message)) return true;
    current = e.cause;
  }
  return false;
}

export function isRscConnectionClosedEvent(
  event: SentryFilterEvent,
  hint?: { originalException?: unknown },
): boolean {
  if (isRscConnectionClosedError(hint?.originalException)) return true;
  if (isRscConnectionClosedMessage(event.message)) return true;
  for (const value of event.exception?.values ?? []) {
    if (isRscConnectionClosedMessage(value?.value)) return true;
  }
  return false;
}

/**
 * Home required-read containment from `_home-deadline.ts`. Same stall class
 * as watch: an 8s reject so a hung snapshot cannot pin `/` until Vercel's
 * 300s kill. The throw lives inside a Suspense slot, so the document is
 * often HTTP 200 and `onRequestError` never sees the original message —
 * the client error boundary then reports the omitted production wrapper
 * (JAVASCRIPT-NEXTJS-C). Named matching here covers the cases where the
 * server *does* see `Home feed exceeded 8000ms`.
 */
const HOME_READ_TIMEOUT = /HomeReadTimeoutError|Home feed exceeded \d+ms/;

export function isHomeReadTimeoutEvent(
  event: SentryFilterEvent,
  hint?: { originalException?: unknown },
): boolean {
  const { orig, text } = exceptionHaystack(event, hint);
  if (orig && 'name' in orig && orig.name === 'HomeReadTimeoutError') return true;
  return HOME_READ_TIMEOUT.test(text);
}

/**
 * Next.js production reconstruction of a Server Component throw. The real
 * message is stripped; only `digest` remains. `error.tsx` / `global-error`
 * `captureException` this as Sentry JAVASCRIPT-NEXTJS-C, which then groups
 * every production RSC failure into one unactionable issue and spends the
 * shared 5K/month org quota. Server `onRequestError` still receives the
 * original when the request itself fails. Always drop — sampling the
 * wrapper reopens the issue the same way WatchReadTimeoutError did after
 * #1037.
 *
 * Match the omitted-details sentence, not a bare "Server Components render"
 * fragment: React also uses that fragment when wrapping unrelated causes.
 */
const OMITTED_SERVER_COMPONENT_RENDER =
  /An error occurred in the Server Components render\. The specific message is omitted in production builds/;

function messageChainMatches(orig: object | null, pattern: RegExp): boolean {
  let current: unknown = orig;
  for (let depth = 0; depth < 3 && typeof current === 'object' && current != null; depth++) {
    const message =
      'message' in current && typeof current.message === 'string' ? current.message : '';
    if (pattern.test(message)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export function isOmittedServerComponentRenderEvent(
  event: SentryFilterEvent,
  hint?: { originalException?: unknown },
): boolean {
  const { orig, text } = exceptionHaystack(event, hint);
  if (OMITTED_SERVER_COMPONENT_RENDER.test(text)) return true;
  return messageChainMatches(orig, OMITTED_SERVER_COMPONENT_RENDER);
}

/**
 * YouTube's widget API (loaded onto our origin as `www-widgetapi.js`) minifies
 * its deferred-callback helper to names like `La`. Uncaught throws from that
 * timer — Android WebView bridge GC, a dying embed, an internal player fault —
 * arrive in Sentry as `Error: La` (empty/useless message + culprit function,
 * or the identifier itself as `exception.value`). Twitch's embed script does
 * the same Closure-style 1–3 character names.
 *
 * Not a first-party React/Next throw and not the Render worker. Always drop:
 * leftover copies spend the shared 5K/month org quota and cannot be acted on.
 * Real first-party errors keep long messages; do not match those.
 */
const MINIFIED_IDENTIFIER = /^[$_A-Za-z][$\w]{0,2}$/;

const THIRD_PARTY_PLAYER_SCRIPT =
  /youtube\.com\/(?:s\/player|iframe_api)|www-widgetapi|ytimg\.com|googlevideo\.com|player\.twitch\.tv|twitchcdn\.net|twitch\.tv\/[^/?#]*embed/i;

const FIRST_PARTY_SCRIPT = /_next\/static|vspodex\.app|tsubaki[^\s]*vercel\.app|apps\/web\//i;

/** Client `denyUrls`: errors that *originate* in the embed scripts. */
export const CLIENT_PLAYER_DENY_URLS: readonly RegExp[] = [
  /youtube\.com\/s\/player\//i,
  /www-widgetapi/i,
  /youtube\.com\/iframe_api/i,
  /ytimg\.com/i,
  /player\.twitch\.tv/i,
  /twitchcdn\.net/i,
];

function stackHaystack(
  event: SentryFilterEvent,
  hint?: { originalException?: unknown },
): { frames: SentryStackFrame[]; text: string } {
  const frames =
    event.exception?.values?.flatMap((value) => value?.stacktrace?.frames ?? []) ?? [];
  const raw = hint?.originalException;
  const origStack =
    typeof raw === 'object' && raw !== null && 'stack' in raw && typeof raw.stack === 'string'
      ? raw.stack
      : '';
  const frameText = frames
    .map((frame) => `${frame.filename ?? ''} ${frame.abs_path ?? ''} ${frame.function ?? ''}`)
    .join('\n');
  return { frames, text: `${event.culprit ?? ''}\n${origStack}\n${frameText}` };
}

function minifiedIdentifierFrom(value: string): string | null {
  const trimmed = value.replace(/^Error:\s*/i, '').trim();
  return MINIFIED_IDENTIFIER.test(trimmed) ? trimmed : null;
}

export function isMinifiedPlayerIdentifierEvent(
  event: SentryFilterEvent,
  hint?: { originalException?: unknown },
): boolean {
  const { orig } = exceptionHaystack(event, hint);
  const origMessage =
    orig && 'message' in orig && typeof orig.message === 'string' ? orig.message : '';
  const value = event.exception?.values?.[0]?.value ?? '';
  const candidate =
    minifiedIdentifierFrom(origMessage) ??
    minifiedIdentifierFrom(value) ??
    minifiedIdentifierFrom(event.message ?? '');
  const { frames, text: stackText } = stackHaystack(event, hint);
  const thirdParty = THIRD_PARTY_PLAYER_SCRIPT.test(stackText);
  const firstParty = FIRST_PARTY_SCRIPT.test(stackText);

  if (candidate) {
    // We never throw 1–3 character identifiers. Require no first-party script
    // (or a player script) so a future first-party `Error('id')` would survive.
    return thirdParty || !firstParty;
  }

  // Empty message: Sentry titles `{type}: {function}` → `Error: La`.
  // Only the crashing (newest) frame counts — a first-party TypeError that
  // merely *called* into the widget API must still report.
  const topFrame = frames.at(-1);
  const originText = `${topFrame?.filename ?? ''} ${topFrame?.abs_path ?? ''} ${event.culprit ?? ''}`;
  const topIdent =
    minifiedIdentifierFrom(topFrame?.function ?? '') ??
    minifiedIdentifierFrom((event.culprit ?? '').split(/[@/]/).pop() ?? '');
  return Boolean(topIdent) && THIRD_PARTY_PLAYER_SCRIPT.test(originText);
}

/**
 * YouTube's widget API (and Twitch's embed script) are Closure-compiled.
 * After the player is destroyed — SPA nav, live rejoin, a dying in-app
 * WebView — a leftover timer still reads a short renamed field such as
 * `M_ID` off an undefined instance. Chromium reports that as
 * `TypeError: Cannot read properties of undefined (reading 'M_ID')`
 * (JAVASCRIPT-NEXTJS-D). The identifier does not exist in first-party
 * code; CSP only allows youtube / ytimg / player.twitch.tv scripts onto
 * the page besides our bundle.
 *
 * Always drop. Leftover copies spend the shared 5K/month org quota and
 * cannot be acted on. Do not match ordinary property names (`length`,
 * `playVideo`) — those can still be ours.
 */
const CLOSURE_EMBED_PROPERTY = /^[A-Z]_[A-Z0-9]{1,4}$/;

const EMBED_PROPERTY_ACCESS = [
  /reading ['"]([A-Z]_[A-Z0-9]{1,4})['"]/,
  /property ['"]([A-Z]_[A-Z0-9]{1,4})['"] of undefined/,
  /evaluating ['"][^'"]*\.([A-Z]_[A-Z0-9]{1,4})['"]/,
] as const;

function closureEmbedPropertyFrom(text: string): string | null {
  for (const pattern of EMBED_PROPERTY_ACCESS) {
    const match = text.match(pattern);
    const name = match?.[1];
    if (name && CLOSURE_EMBED_PROPERTY.test(name)) return name;
  }
  return null;
}

export function isMinifiedEmbedPropertyEvent(
  event: SentryFilterEvent,
  hint?: { originalException?: unknown },
): boolean {
  const { orig, text } = exceptionHaystack(event, hint);
  if (orig && 'name' in orig && typeof orig.name === 'string' && orig.name.length > 0) {
    if (orig.name !== 'TypeError' && orig.name !== 'Error') return false;
  }
  return closureEmbedPropertyFrom(text) != null;
}

/**
 * Android WebView / Chromium JavaScriptInterface GC. The native Java object
 * backing `postMessage` (and other injected methods) has already been
 * collected; Chromium then throws `Error invoking postMessage: Java object
 * is gone` into the page. YouTube and Twitch embeds hit this on Android
 * in-app browsers when the WebView is recycled mid-playback. Not a
 * first-party fault and not the Render worker. Always drop: leftover
 * copies spend the shared 5K/month org quota.
 */
const ANDROID_WEBVIEW_BRIDGE = /Java object is gone/;

export function isAndroidWebViewBridgeEvent(
  event: SentryFilterEvent,
  hint?: { originalException?: unknown },
): boolean {
  const { orig, text } = exceptionHaystack(event, hint);
  if (orig && 'message' in orig && typeof orig.message === 'string' && ANDROID_WEBVIEW_BRIDGE.test(orig.message)) {
    return true;
  }
  return ANDROID_WEBVIEW_BRIDGE.test(text);
}

/** Handshake timeouts and required-read deadlines (watch, home) share one stall class. */
export function isExpectedStallEvent(
  event: SentryFilterEvent,
  hint?: { originalException?: unknown },
): boolean {
  return (
    isHandshakeTimeoutEvent(event, hint) ||
    isWatchReadTimeoutEvent(event, hint) ||
    isHomeReadTimeoutEvent(event, hint)
  );
}

/**
 * Watch required-read timeouts are always dropped. Handshake and home-feed
 * timeouts keep the first `limit` events per isolate, then drop. Anything
 * else is kept (the caller's general cap still applies).
 */
export function makeExpectedStallSampler(limit = 2) {
  const cap = makeEventCap(limit);
  return (event: SentryFilterEvent, hint?: { originalException?: unknown }) => {
    if (isWatchReadTimeoutEvent(event, hint)) return false;
    if (!isExpectedStallEvent(event, hint)) return true;
    return cap();
  };
}

export function makeHandshakeTimeoutSampler(limit = 2) {
  return makeExpectedStallSampler(limit);
}
