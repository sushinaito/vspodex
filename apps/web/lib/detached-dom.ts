/**
 * DOM that React thinks it owns, but a third party (YouTube/Twitch IFrame
 * APIs, a translator, a browser extension) has already moved or replaced.
 *
 * The failure is always the same NotFoundError from `removeChild` /
 * `insertBefore` / `replaceChild`. Sentry issue JAVASCRIPT-NEXTJS-4: the
 * watch YouTube player wraps a React-managed <iframe> with
 * `new YT.Player(iframe)`, the IFrame API replaces that node, and React's
 * next unmount (live-rejoin re-key, SPA nav, BGM track change) tries to
 * remove the original. Twitch's cleanup `while (firstChild) removeChild`
 * hits the same race when the embed mutates the container during teardown.
 *
 * The players now host the embed inside a stable empty div React owns, so
 * the API can replace children freely. `clearHost` is the teardown helper
 * that will not throw if a child is already gone.
 *
 * Leftover copies of this error are not all the same class of noise:
 * browser extensions (Translate, Grammarly) are dropped; copies that fire
 * while a first-party player is mounted are kept so a remaining
 * host-element bug is visible; unmatched copies are sampled rather than
 * universally discarded.
 *
 * WebKit/Safari reports the same DOMException as
 * `NotFoundError: The object can not be found here.` with no method name
 * (JAVASCRIPT-NEXTJS-E). Chromium/Firefox wording is in the first patterns;
 * the Safari/legacy WebKit lines must stay or error-boundary recovery never
 * runs and every copy spends Sentry quota.
 *
 * "While a player is mounted" is a DOM check, not a stack check, on
 * purpose. A production stack is `…/_next/static/chunks/<hash>.js` on every
 * frame — the source path a dev (Turbopack) stack carries is gone — so a
 * filename regex for `_player` / `music-player` matches only in dev, where
 * Sentry is not even enabled. The players stamp their host elements with
 * `FIRST_PARTY_PLAYER_HOST_ATTR`; `beforeSend` runs in the browser and can
 * see them.
 */

const DETACHED_NODE_PATTERNS = [
  /failed to execute '(?:removeChild|insertBefore|replaceChild)' on 'Node'/i,
  /the node to be removed is not a child of this node/i,
  /the node before which the new node is to be inserted is not a child of this node/i,
  // WebKit / Safari DOMException description (code 8). No method name.
  /the object can not be found here/i,
  /an attempt was made to reference a node in a context where it does not exist/i,
] as const;

const EXTENSION_STACK = /chrome-extension:|moz-extension:|safari-web-extension:|safari-extension:/i;
/**
 * Dev-only: Turbopack dev chunk names embed the source path. Kept so a local
 * repro with a DSN set still reports at 100%; it cannot match in production
 * (see the module comment) — `playerMounted` is the signal that can.
 */
const FIRST_PARTY_PLAYER_STACK = /detached-dom|_player|music-player/i;

/**
 * Attribute the watch and BGM players put on the element that hosts the
 * third-party embed. Present in the document ⇒ a first-party player is live,
 * and a removeChild-family error is worth reporting in full.
 */
export const FIRST_PARTY_PLAYER_HOST_ATTR = 'data-ts-player-host';
/** Spread onto the host element: `<div ref={hostRef} {...FIRST_PARTY_PLAYER_HOST_PROPS} />`. */
export const FIRST_PARTY_PLAYER_HOST_PROPS = { [FIRST_PARTY_PLAYER_HOST_ATTR]: '' } as const;

export function hasFirstPartyPlayerMounted(
  doc: Pick<Document, 'querySelector'> | null | undefined,
): boolean {
  if (!doc) return false;
  try {
    return doc.querySelector(`[${FIRST_PARTY_PLAYER_HOST_ATTR}]`) != null;
  } catch {
    return false;
  }
}

function matchesDetachedDom(error: { name?: unknown; message?: unknown }): boolean {
  const message = typeof error.message === 'string' ? error.message : '';
  if (!DETACHED_NODE_PATTERNS.some((p) => p.test(message))) return false;
  // Chromium names this NotFoundError; some wrappers leave the name as
  // DOMException or Error. The message is the stable signal.
  if (typeof error.name === 'string' && error.name.length > 0) {
    return (
      error.name === 'NotFoundError' ||
      error.name === 'DOMException' ||
      error.name === 'Error'
    );
  }
  return true;
}

export function isDetachedDomNodeError(error: unknown): boolean {
  if (typeof error === 'string') {
    return matchesDetachedDom({ message: error });
  }
  let current: unknown = error;
  for (let depth = 0; depth < 3 && typeof current === 'object' && current != null; depth++) {
    if (matchesDetachedDom(current as { name?: unknown; message?: unknown })) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export type DetachedDomSentryEvent = {
  exception?: { values?: Array<{ value?: string; type?: string } | undefined> };
  message?: string;
};

/**
 * Sentry sometimes delivers this family with no `originalException` — only
 * `exception.values[0].type/value` (the grouping title
 * `NotFoundError: The object can not be found here.`). Recovery still uses
 * `isDetachedDomNodeError`; `beforeSend` must look at both.
 */
export function detachedDomErrorFromSentryHint(
  event?: DetachedDomSentryEvent,
  hint?: { originalException?: unknown },
): unknown {
  if (hint?.originalException != null) return hint.originalException;
  const value = event?.exception?.values?.[0];
  if (value && (value.type || value.value)) {
    return { name: value.type, message: value.value };
  }
  if (typeof event?.message === 'string' && event.message.length > 0) {
    return { message: event.message };
  }
  return null;
}

export function isDetachedDomNodeEvent(
  event?: DetachedDomSentryEvent,
  hint?: { originalException?: unknown },
): boolean {
  return isDetachedDomNodeError(detachedDomErrorFromSentryHint(event, hint));
}

export const DETACHED_DOM_RECOVER_KEY = 'ts:detached-dom-recovered-at';
export const DETACHED_DOM_RECOVER_WINDOW_MS = 60_000;

/**
 * One remount per window. A translator that keeps mutating the tree would
 * otherwise loop reset() forever; the second hit falls through to the
 * manual error UI.
 */
export function markDetachedDomRecover(
  now: number,
  storage: Pick<Storage, 'getItem' | 'setItem'>,
): boolean {
  const last = Number(storage.getItem(DETACHED_DOM_RECOVER_KEY) ?? 0);
  if (Number.isFinite(last) && last > 0 && now - last < DETACHED_DOM_RECOVER_WINDOW_MS) {
    return false;
  }
  storage.setItem(DETACHED_DOM_RECOVER_KEY, String(now));
  return true;
}

export type DetachedDomRecoverPlan = 'ignore' | 'reset' | 'manual';

/**
 * Decide what an error boundary should do for this error. Always safe to
 * call at the start of a new `error` identity: a refused second recover
 * returns `manual` so the caller can clear a leftover loading state.
 */
export function planDetachedDomRecover(
  error: unknown,
  now: number,
  storage: Pick<Storage, 'getItem' | 'setItem'>,
): DetachedDomRecoverPlan {
  if (!isDetachedDomNodeError(error)) return 'ignore';
  try {
    return markDetachedDomRecover(now, storage) ? 'reset' : 'manual';
  } catch {
    return 'manual';
  }
}

export function stackTextFromDetachedDomHint(
  error: unknown,
  event?: {
    exception?: {
      values?: Array<{
        stacktrace?: { frames?: Array<{ filename?: string; abs_path?: string }> };
      }>;
    };
  },
): string {
  const parts: string[] = [];
  if (error instanceof Error && typeof error.stack === 'string') parts.push(error.stack);
  for (const value of event?.exception?.values ?? []) {
    for (const frame of value.stacktrace?.frames ?? []) {
      if (frame.filename) parts.push(frame.filename);
      if (frame.abs_path) parts.push(frame.abs_path);
    }
  }
  return parts.join('\n');
}

/**
 * Whether a matching removeChild family event should reach Sentry.
 *
 * Extension stacks are dropped. Copies raised while a first-party player is
 * mounted (`playerMounted`, from `hasFirstPartyPlayerMounted`) are kept —
 * this code path itself used to be the source, and a minified production
 * stack carries nothing else that says "player". Unknown origin is sampled.
 */
export function shouldReportDetachedDomError(
  error: unknown,
  stackText: string,
  sample: () => number = Math.random,
  playerMounted = false,
): boolean {
  if (!isDetachedDomNodeError(error)) return true;
  if (EXTENSION_STACK.test(stackText)) return false;
  if (playerMounted || FIRST_PARTY_PLAYER_STACK.test(stackText)) return true;
  return sample() < 0.05;
}

/**
 * Empty a host that third-party scripts insert into. `replaceChildren` is
 * the straightforward API; both it and the `removeChild` fallback are
 * wrapped because the whole point of this helper is that the child list
 * can change under us.
 */
export function clearHost(host: ParentNode | null | undefined): void {
  if (!host) return;
  try {
    host.replaceChildren();
    return;
  } catch {
    // fall through to the loop
  }
  try {
    while (host.firstChild) {
      host.removeChild(host.firstChild);
    }
  } catch {
    // A child was stolen between the check and the remove, or the host
    // itself was detached. Either way there is nothing left for us to do.
  }
}

export function mountHostedIframe(
  host: HTMLElement,
  options: {
    src: string;
    title: string;
    allow: string;
    className?: string;
  },
): HTMLIFrameElement {
  const iframe = document.createElement('iframe');
  iframe.src = options.src;
  iframe.title = options.title;
  iframe.allow = options.allow;
  iframe.setAttribute('allowfullscreen', '');
  if (options.className) iframe.className = options.className;
  host.appendChild(iframe);
  return iframe;
}
