/**
 * Browser runtime. Next.js loads this before any application code.
 *
 * This is the half of the app that was genuinely unmonitored. Server faults
 * already surface in Vercel's runtime logs, but a client crash rendered
 * app/global-error.tsx and then vanished — production has no console to read,
 * and a client-side throw never reaches Vercel. Every fatal in this project's
 * history (chunk skew, the React #300 watch-nav crash, React #418 on stale
 * bakes) was a client crash found by a human noticing, then reconstructed
 * backwards from logs.
 */
import * as Sentry from '@sentry/nextjs';

import {
  detachedDomErrorFromSentryHint,
  hasFirstPartyPlayerMounted,
  isDetachedDomNodeEvent,
  shouldReportDetachedDomError,
  stackTextFromDetachedDomHint,
} from '@/lib/detached-dom';
import {
  CLIENT_DSN,
  CLIENT_EXTENSION_DENY_URLS,
  CLIENT_PLAYER_DENY_URLS,
  commonOptions,
  isAndroidWebViewBridgeEvent,
  isBrowserExtensionRuntimeEvent,
  isHomeReadTimeoutEvent,
  isMinifiedEmbedPropertyEvent,
  isMinifiedPlayerIdentifierEvent,
  isOmittedServerComponentRenderEvent,
  isRscConnectionClosedEvent,
  isWatchReadTimeoutEvent,
  makeEventCap,
} from '@/lib/sentry-shared';
import { isStaleBundleError } from '@/lib/stale-bundle';

const withinCap = makeEventCap(5);

Sentry.init({
  ...commonOptions,
  dsn: CLIENT_DSN,
  enabled: CLIENT_DSN.length > 0,

  ignoreErrors: [
    // Benign layout-loop warning that browsers report as an uncaught error.
    'ResizeObserver loop completed with undelivered notifications',
    'ResizeObserver loop limit exceeded',
    // Viewer navigated away mid-request. Not a fault.
    'AbortError',
    // Server watch containment; duplicate if the message reaches error.tsx.
    /Watch \S+ lookup exceeded \d+ms/,
    'The operation was aborted',
    'NetworkError when attempting to fetch resource',
    // React Flight RSC abort when the streamed document ends early.
    // Cause-chain wraps still go through beforeSend.
    'Connection closed.',
    // Browser extensions injecting into the page. Not our stack.
    /^chrome-extension:\/\//,
    /^moz-extension:\/\//,
    // Extension runtime.sendMessage after the tab is gone (JAVASCRIPT-NEXTJS-H).
    // WebKit wording; the one event came from a Safari Web Extension on iOS.
    'Invalid call to runtime.sendMessage(). Tab not found.',
    'Extension context invalidated',
    // Next.js production RSC reconstruction — real message omitted.
    'An error occurred in the Server Components render. The specific message is omitted in production builds',
    // YouTube/Twitch embed scripts minify helpers to `La` / `$a`. Sentry then
    // groups empty-message throws as `Error: La` (JAVASCRIPT-NEXTJS-B).
    /^[$_A-Za-z][$\w]{0,2}$/,
    // Closure-minified embed internals after teardown (JAVASCRIPT-NEXTJS-D).
    /reading ['"]M_ID['"]/,
    /property ['"]M_ID['"] of undefined/,
    // Android WebView JavaScriptInterface GC. Chromium throws this when the
    // native Java object behind postMessage has already been collected —
    // typical of YouTube/Twitch embeds in Android in-app browsers.
    'Java object is gone',
  ],

  // Stack-frame URLs. ignoreErrors above only matches the message string,
  // so an extension frame with a sanitized "Tab not found" title still
  // reports unless denyUrls drops it. The player list covers errors that
  // originate in the embed scripts themselves, including deferred
  // widget-API callbacks. First-party `_next/static` frames still report.
  denyUrls: [...CLIENT_EXTENSION_DENY_URLS, ...CLIENT_PLAYER_DENY_URLS],

  beforeSend(event, hint) {
    // Production Server Component throws arrive here with the message
    // stripped. The original, when the request itself fails, is already
    // on the server event. Capturing the wrapper groups every RSC
    // failure as JAVASCRIPT-NEXTJS-C and spends the org quota.
    if (isOmittedServerComponentRenderEvent(event, hint)) return null;
    // Required-read containment is a server throw. If the message still
    // reaches the client error boundary, it is a duplicate of the server
    // event and the same stall flood.
    if (isWatchReadTimeoutEvent(event, hint) || isHomeReadTimeoutEvent(event, hint)) return null;
    if (isBrowserExtensionRuntimeEvent(event, hint)) return null;
    if (isRscConnectionClosedEvent(event, hint)) return null;
    if (isMinifiedPlayerIdentifierEvent(event, hint)) return null;
    if (isMinifiedEmbedPropertyEvent(event, hint)) return null;
    if (isAndroidWebViewBridgeEvent(event, hint)) return null;
    // Stale-bundle failures already self-heal: useStaleBundleReload hard-reloads
    // the tab once and the client recovers. Reporting them would spend the free
    // tier on a class of error we neither act on nor can act on — and it is
    // exactly the class that arrives in floods. Reusing the shared predicate
    // rather than re-matching messages here is deliberate: the chunk-error
    // family varies by bundler and browser, and one copy of that knowledge is
    // enough (lib/stale-bundle.ts owns it).
    if (isStaleBundleError(hint?.originalException)) return null;
    if (isDetachedDomNodeEvent(event, hint)) {
      const detached = detachedDomErrorFromSentryHint(event, hint);
      const stack = stackTextFromDetachedDomHint(detached, event);
      // A production stack is all hashed chunk URLs, so "is one of our
      // players on the page right now" is the first-party signal, not a
      // filename match (lib/detached-dom.ts explains).
      const playerMounted = hasFirstPartyPlayerMounted(
        typeof document === 'undefined' ? null : document,
      );
      if (!shouldReportDetachedDomError(detached, stack, Math.random, playerMounted)) {
        return null;
      }
    }

    if (!withinCap()) return null;
    return event;
  },
});

/**
 * Ties an error to the navigation that triggered it — the difference between
 * "crashed" and "crashed going from /watch to /channels".
 */
export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
