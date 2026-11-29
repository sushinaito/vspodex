/**
 * Node.js server runtime. Loaded by instrumentation.ts via dynamic import so
 * Sentry initializes before the modules it auto-instruments are pulled in.
 */
import * as Sentry from '@sentry/nextjs';

import {
  SERVER_DSN,
  commonOptions,
  isDestinationStreamClosedEarlyEvent,
  isOmittedServerComponentRenderEvent,
  isRscConnectionClosedEvent,
  makeEventCap,
  makeExpectedStallSampler,
} from '@/lib/sentry-shared';

const withinCap = makeEventCap(20);
const allowStallEvent = makeExpectedStallSampler(2);

Sentry.init({
  ...commonOptions,
  dsn: SERVER_DSN,
  enabled: SERVER_DSN.length > 0,
  // Frame locals are deliberately NOT captured. The frames most likely to
  // throw hold secrets in their locals — `connectionString` in the DB client
  // factory, `secret`/`bodyText` in the webhook handlers, `apiKeys` in the
  // music-duration refresh — and Sentry's server-side scrubber only masks
  // names like `secret`/`apikey`, not `connectionString` or `apiKeysRaw`.
  // (Security review 2026-09-02.)
  includeLocalVariables: false,
  ignoreErrors: [
    // WatchReadTimeoutError is designed containment; matching the message
    // here covers capture paths that skip beforeSend. Handshake stalls stay
    // on the isolate sampler in beforeSend so a real outage can still page.
    /Watch \S+ lookup exceeded \d+ms/,
    // Next 16.3 Node RSC client-abort (vercel/next.js#96704). Cause-chain
    // wraps still go through beforeSend.
    'The destination stream closed early.',
    // React Flight RSC abort (`Error: Connection closed.`). Cause-chain
    // wraps still go through beforeSend.
    'Connection closed.',
  ],
  beforeSend(event, hint) {
    if (isOmittedServerComponentRenderEvent(event, hint)) return null;
    if (isDestinationStreamClosedEarlyEvent(event, hint)) return null;
    if (isRscConnectionClosedEvent(event, hint)) return null;
    if (!allowStallEvent(event, hint)) return null;
    return withinCap() ? event : null;
  },
});
