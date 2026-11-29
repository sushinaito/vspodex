/**
 * Edge runtime (proxy/middleware and any edge-rendered route). Loaded by
 * instrumentation.ts via dynamic import.
 *
 * No `includeLocalVariables` here — it is a Node-only option.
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
  ignoreErrors: [
    // Same watch-timeout ignore as sentry.server.config.ts — capture paths
    // that skip beforeSend still must not spend org quota.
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
