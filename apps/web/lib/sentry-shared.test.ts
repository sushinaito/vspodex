import { describe, expect, it } from 'vitest';

import {
  CLIENT_EXTENSION_DENY_URLS,
  CLIENT_PLAYER_DENY_URLS,
  isAndroidWebViewBridgeEvent,
  isBrowserExtensionRuntimeEvent,
  isDestinationStreamClosedEarlyError,
  isDestinationStreamClosedEarlyEvent,
  isExpectedStallEvent,
  isHandshakeTimeoutEvent,
  isHomeReadTimeoutEvent,
  isMinifiedEmbedPropertyEvent,
  isMinifiedPlayerIdentifierEvent,
  isOmittedServerComponentRenderEvent,
  isRscConnectionClosedError,
  isRscConnectionClosedEvent,
  isWatchReadTimeoutEvent,
  makeExpectedStallSampler,
  makeHandshakeTimeoutSampler,
} from './sentry-shared';

describe('isHandshakeTimeoutEvent', () => {
  it('matches the postgres.js CONNECT_TIMEOUT shape Sentry groups as JAVASCRIPT-NEXTJS-5', () => {
    const err = Object.assign(new Error('write CONNECT_TIMEOUT pooler.example.test:6543'), {
      code: 'CONNECT_TIMEOUT',
      errno: 'CONNECT_TIMEOUT',
    });
    expect(
      isHandshakeTimeoutEvent(
        { exception: { values: [{ type: 'Error', value: err.message }] } },
        { originalException: err },
      ),
    ).toBe(true);
  });

  it('matches on the event message even without originalException', () => {
    expect(
      isHandshakeTimeoutEvent({
        exception: {
          values: [{ value: 'write CONNECT_TIMEOUT pooler.example.test:6543' }],
        },
      }),
    ).toBe(true);
  });

  it('does not drop ambiguous post-connect failures', () => {
    const err = Object.assign(new Error('write CONNECTION_CLOSED pooler.example.test:6543'), {
      code: 'CONNECTION_CLOSED',
    });
    expect(
      isHandshakeTimeoutEvent(
        { exception: { values: [{ value: err.message }] } },
        { originalException: err },
      ),
    ).toBe(false);
    expect(
      isHandshakeTimeoutEvent(
        { exception: { values: [{ value: 'write ECONNRESET' }] } },
        { originalException: Object.assign(new Error('write ECONNRESET'), { code: 'ECONNRESET' }) },
      ),
    ).toBe(false);
    const wrappedClosed = Object.assign(
      new Error('Failed query: select "stream"."id"\nparams:'),
      { cause: err },
    );
    expect(
      isHandshakeTimeoutEvent(
        { exception: { values: [{ value: wrappedClosed.message }] } },
        { originalException: wrappedClosed },
      ),
    ).toBe(false);
  });

  it('lets a real programming error through', () => {
    const err = new TypeError('Cannot read properties of undefined');
    expect(
      isHandshakeTimeoutEvent(
        { exception: { values: [{ type: 'TypeError', value: err.message }] } },
        { originalException: err },
      ),
    ).toBe(false);
  });

  it('does not treat a statement timeout as handshake noise', () => {
    const err = new Error('canceling statement due to statement timeout');
    expect(
      isHandshakeTimeoutEvent(
        { exception: { values: [{ value: err.message }] } },
        { originalException: err },
      ),
    ).toBe(false);
  });

  it('matches the DrizzleQueryError wrap Sentry groups as JAVASCRIPT-NEXTJS-7', () => {
    const cause = Object.assign(new Error('write CONNECT_TIMEOUT pooler.example.test:6543'), {
      code: 'CONNECT_TIMEOUT',
      errno: 'CONNECT_TIMEOUT',
    });
    const wrapped = Object.assign(
      new Error(
        'Failed query: select "stream"."id", "stream"."platform", "stream"."platform_video_id", "stream"."title", "stream"."status", "stream"."scheduled_start_at", "stream"."actual_start_at", "stream"."actual_end_at", "stream"."thumbnail_url", "stream"."concurrent_viewers"\nparams:',
      ),
      { cause },
    );
    expect(
      isHandshakeTimeoutEvent(
        { exception: { values: [{ type: 'Error', value: wrapped.message }] } },
        { originalException: wrapped },
      ),
    ).toBe(true);
  });

  it('matches a chained CONNECT_TIMEOUT value without originalException', () => {
    expect(
      isHandshakeTimeoutEvent({
        exception: {
          values: [
            {
              type: 'Error',
              value:
                'Failed query: select "stream"."id", "stream"."platform", "stream"."platform_video_id"',
            },
            { type: 'Error', value: 'write CONNECT_TIMEOUT pooler.example.test:6543' },
          ],
        },
      }),
    ).toBe(true);
  });

  it('does not treat a drizzle-wrapped SQL error as a handshake stall', () => {
    const cause = Object.assign(new Error('duplicate key value violates unique constraint'), {
      code: '23505',
    });
    const wrapped = Object.assign(
      new Error('Failed query: insert into stream (id) values ($1)\nparams:'),
      { cause },
    );
    expect(
      isHandshakeTimeoutEvent(
        { exception: { values: [{ value: wrapped.message }] } },
        { originalException: wrapped },
      ),
    ).toBe(false);
  });
});

describe('isWatchReadTimeoutEvent', () => {
  it('matches the WatchReadTimeoutError shape Sentry groups as JAVASCRIPT-NEXTJS-6', () => {
    const err = Object.assign(new Error('Watch stream lookup exceeded 8000ms'), {
      name: 'WatchReadTimeoutError',
    });
    expect(
      isWatchReadTimeoutEvent(
        { exception: { values: [{ type: 'WatchReadTimeoutError', value: err.message }] } },
        { originalException: err },
      ),
    ).toBe(true);
    expect(
      isHandshakeTimeoutEvent(
        { exception: { values: [{ value: err.message }] } },
        { originalException: err },
      ),
    ).toBe(false);
  });

  it('matches on type or message without originalException', () => {
    expect(
      isWatchReadTimeoutEvent({
        exception: { values: [{ type: 'WatchReadTimeoutError', value: 'Watch clip lookup exceeded 8000ms' }] },
      }),
    ).toBe(true);
    expect(
      isWatchReadTimeoutEvent({
        exception: { values: [{ value: 'Watch external lookup exceeded 8000ms' }] },
      }),
    ).toBe(true);
  });

  it('matches when Next wraps the timeout behind a generic first exception value', () => {
    expect(
      isWatchReadTimeoutEvent({
        exception: {
          values: [
            { type: 'Error', value: 'An error occurred in the Server Components render.' },
            { type: 'WatchReadTimeoutError', value: 'Watch external lookup exceeded 8000ms' },
          ],
        },
      }),
    ).toBe(true);
  });

  it('does not treat an unrelated timeout as watch containment', () => {
    expect(
      isWatchReadTimeoutEvent({
        exception: { values: [{ value: 'Task timed out after 40 seconds' }] },
      }),
    ).toBe(false);
    expect(
      isWatchReadTimeoutEvent(
        { exception: { values: [{ value: 'slot deadline 10000ms exceeded' }] } },
        { originalException: new Error('slot deadline 10000ms exceeded') },
      ),
    ).toBe(false);
  });
});

describe('isBrowserExtensionRuntimeEvent', () => {
  it('matches the WebKit runtime.sendMessage wording Sentry groups as JAVASCRIPT-NEXTJS-H', () => {
    const err = new Error('Invalid call to runtime.sendMessage(). Tab not found.');
    expect(
      isBrowserExtensionRuntimeEvent(
        { exception: { values: [{ type: 'Error', value: err.message }] } },
        { originalException: err },
      ),
    ).toBe(true);
  });

  it('matches on the event message even without originalException', () => {
    expect(
      isBrowserExtensionRuntimeEvent({
        exception: { values: [{ value: 'Invalid call to runtime.sendMessage(). Tab not found.' }] },
      }),
    ).toBe(true);
    expect(
      isBrowserExtensionRuntimeEvent({
        message: 'Error: Invalid call to runtime.sendMessage(). Tab not found.',
      }),
    ).toBe(true);
  });

  it('matches Extension context invalidated from a reloaded content script', () => {
    expect(
      isBrowserExtensionRuntimeEvent({
        exception: { values: [{ type: 'Error', value: 'Extension context invalidated' }] },
      }),
    ).toBe(true);
  });

  it('does not drop a first-party Window.postMessage failure', () => {
    const err = new Error("Failed to execute 'postMessage' on 'Window': Invalid target origin");
    expect(
      isBrowserExtensionRuntimeEvent(
        { exception: { values: [{ type: 'Error', value: err.message }] } },
        { originalException: err },
      ),
    ).toBe(false);
  });

  it('does not treat a generic Tab not found page as extension noise', () => {
    expect(
      isBrowserExtensionRuntimeEvent({
        exception: { values: [{ value: 'Tab not found' }] },
      }),
    ).toBe(false);
  });

  it('denyUrls match extension schemes and not first-party chunks', () => {
    expect(CLIENT_EXTENSION_DENY_URLS.some((pattern) => pattern.test('chrome-extension://abc/content.js'))).toBe(
      true,
    );
    expect(CLIENT_EXTENSION_DENY_URLS.some((pattern) => pattern.test('moz-extension://abc/inject.js'))).toBe(true);
    expect(
      CLIENT_EXTENSION_DENY_URLS.some((pattern) => pattern.test('https://www.vspodex.app/_next/static/chunks/app.js')),
    ).toBe(false);
  });
});

describe('isDestinationStreamClosedEarlyEvent', () => {
  it('matches the Next.js onRequestError shape Sentry groups as JAVASCRIPT-NEXTJS-F', () => {
    const err = new Error('The destination stream closed early.');
    expect(isDestinationStreamClosedEarlyError(err)).toBe(true);
    expect(
      isDestinationStreamClosedEarlyEvent(
        { exception: { values: [{ type: 'Error', value: err.message }] } },
        { originalException: err },
      ),
    ).toBe(true);
  });

  it('matches on the event message even without originalException', () => {
    expect(
      isDestinationStreamClosedEarlyEvent({
        exception: { values: [{ value: 'The destination stream closed early.' }] },
      }),
    ).toBe(true);
    expect(
      isDestinationStreamClosedEarlyEvent({
        message: 'The destination stream closed early.',
      }),
    ).toBe(true);
  });

  it('walks a one-level cause wrap', () => {
    const wrapped = new Error('rejected');
    wrapped.cause = new Error('The destination stream closed early.');
    expect(isDestinationStreamClosedEarlyError(wrapped)).toBe(true);
    expect(
      isDestinationStreamClosedEarlyEvent(
        { exception: { values: [{ value: wrapped.message }] } },
        { originalException: wrapped },
      ),
    ).toBe(true);
  });

  it('does not treat postgres.js CONNECTION_CLOSED or Flight Connection closed. as this abort', () => {
    const pg = Object.assign(new Error('write CONNECTION_CLOSED pooler.example.test:6543'), {
      code: 'CONNECTION_CLOSED',
    });
    expect(isDestinationStreamClosedEarlyError(pg)).toBe(false);
    expect(isDestinationStreamClosedEarlyError(new Error('Connection closed.'))).toBe(false);
    expect(
      isDestinationStreamClosedEarlyEvent({
        exception: { values: [{ value: 'write CONNECTION_CLOSED pooler.example.test:6543' }] },
      }),
    ).toBe(false);
  });

  it('does not match unrelated stream/close wording', () => {
    expect(isDestinationStreamClosedEarlyError(new Error('The destination stream closed'))).toBe(
      false,
    );
    expect(isDestinationStreamClosedEarlyError(new Error('stream closed early'))).toBe(false);
    expect(isDestinationStreamClosedEarlyError(new Error('WebSocket connection closed'))).toBe(
      false,
    );
    expect(
      isDestinationStreamClosedEarlyEvent({ exception: { values: [{ value: 'TypeError: boom' }] } }),
    ).toBe(false);
  });

  it('is not an expected-stall event — callers drop it outright instead of sampling', () => {
    const event = { exception: { values: [{ value: 'The destination stream closed early.' }] } };
    expect(isExpectedStallEvent(event)).toBe(false);
    expect(isDestinationStreamClosedEarlyEvent(event)).toBe(true);
    const allow = makeExpectedStallSampler(1);
    expect(allow(event)).toBe(true);
  });
});

describe('isRscConnectionClosedEvent', () => {
  it('matches React Flight close() — Sentry groups this as JAVASCRIPT-NEXTJS-8', () => {
    const err = new Error('Connection closed.');
    expect(isRscConnectionClosedError(err)).toBe(true);
    expect(
      isRscConnectionClosedEvent(
        { exception: { values: [{ type: 'Error', value: err.message }] } },
        { originalException: err },
      ),
    ).toBe(true);
  });

  it('matches the Sentry title form and message-only events', () => {
    expect(isRscConnectionClosedEvent({ message: 'Error: Connection closed.' })).toBe(true);
    expect(
      isRscConnectionClosedEvent({
        exception: { values: [{ value: 'Connection closed.' }] },
      }),
    ).toBe(true);
  });

  it('walks a wrapped cause the way React/Next rethrow during render', () => {
    const wrapped = new Error('An error occurred in the Server Components render.', {
      cause: new Error('Connection closed.'),
    });
    expect(isRscConnectionClosedError(wrapped)).toBe(true);
    expect(
      isRscConnectionClosedEvent(
        { exception: { values: [{ value: wrapped.message }] } },
        { originalException: wrapped },
      ),
    ).toBe(true);
  });

  it('does not treat postgres.js CONNECTION_CLOSED as an RSC abort', () => {
    const err = Object.assign(new Error('write CONNECTION_CLOSED pooler.example.test:6543'), {
      code: 'CONNECTION_CLOSED',
      errno: 'CONNECTION_CLOSED',
    });
    expect(isRscConnectionClosedError(err)).toBe(false);
    expect(
      isRscConnectionClosedEvent(
        { exception: { values: [{ value: err.message }] } },
        { originalException: err },
      ),
    ).toBe(false);
    expect(
      isHandshakeTimeoutEvent(
        { exception: { values: [{ value: err.message }] } },
        { originalException: err },
      ),
    ).toBe(false);
  });

  it('does not match unrelated closed/timeout wording', () => {
    expect(isRscConnectionClosedError(new Error('WebSocket connection closed'))).toBe(false);
    expect(isRscConnectionClosedError(new Error('The connection was closed'))).toBe(false);
    expect(isRscConnectionClosedError(new Error('CONNECT_TIMEOUT'))).toBe(false);
    expect(isRscConnectionClosedEvent({ exception: { values: [{ value: 'TypeError: boom' }] } })).toBe(false);
  });

  it('is not an expected-stall event — callers drop it outright instead of sampling', () => {
    const event = { exception: { values: [{ value: 'Connection closed.' }] } };
    expect(isExpectedStallEvent(event)).toBe(false);
    expect(isRscConnectionClosedEvent(event)).toBe(true);
    const allow = makeExpectedStallSampler(1);
    expect(allow(event)).toBe(true);
  });
});

describe('isHomeReadTimeoutEvent', () => {
  it('matches the HomeReadTimeoutError shape from the home 8s snapshot guard', () => {
    const err = Object.assign(new Error('Home feed exceeded 8000ms'), {
      name: 'HomeReadTimeoutError',
    });
    expect(
      isHomeReadTimeoutEvent(
        { exception: { values: [{ type: 'HomeReadTimeoutError', value: err.message }] } },
        { originalException: err },
      ),
    ).toBe(true);
    expect(
      isWatchReadTimeoutEvent(
        { exception: { values: [{ value: err.message }] } },
        { originalException: err },
      ),
    ).toBe(false);
  });

  it('matches on the message without originalException', () => {
    expect(
      isHomeReadTimeoutEvent({
        exception: { values: [{ value: 'Home feed exceeded 8000ms' }] },
      }),
    ).toBe(true);
  });

  it('does not treat watch containment as a home stall', () => {
    expect(
      isHomeReadTimeoutEvent({
        exception: { values: [{ value: 'Watch stream lookup exceeded 8000ms' }] },
      }),
    ).toBe(false);
  });
});

describe('isOmittedServerComponentRenderEvent', () => {
  const omitted =
    'An error occurred in the Server Components render. The specific message is omitted in production builds to avoid leaking sensitive details. A digest property is included on this error instance which may provide additional details about the nature of the error.';

  it('matches the production wrapper Sentry groups as JAVASCRIPT-NEXTJS-C', () => {
    const err = Object.assign(new Error(omitted), { digest: '1234567890' });
    expect(
      isOmittedServerComponentRenderEvent(
        { exception: { values: [{ type: 'Error', value: omitted }] } },
        { originalException: err },
      ),
    ).toBe(true);
  });

  it('matches the truncated Sentry title without originalException', () => {
    expect(
      isOmittedServerComponentRenderEvent({
        exception: {
          values: [
            {
              value:
                'An error occurred in the Server Components render. The specific message is omitted in production builds to avoid leaking sensitive details. A digest property is included on this error instance which may provide additional details about the nature of the...',
            },
          ],
        },
      }),
    ).toBe(true);
  });

  it('walks a one-level cause wrap', () => {
    const wrapped = new Error('Server Components render error', { cause: new Error(omitted) });
    expect(
      isOmittedServerComponentRenderEvent(
        { exception: { values: [{ value: wrapped.message }] } },
        { originalException: wrapped },
      ),
    ).toBe(true);
  });

  it('does not match a bare Server Components fragment or a real programming error', () => {
    expect(
      isOmittedServerComponentRenderEvent({
        exception: { values: [{ value: 'Server Components render error' }] },
      }),
    ).toBe(false);
    expect(
      isOmittedServerComponentRenderEvent(
        { exception: { values: [{ type: 'TypeError', value: 'Cannot read properties of undefined' }] } },
        { originalException: new TypeError('Cannot read properties of undefined') },
      ),
    ).toBe(false);
    expect(isExpectedStallEvent({ exception: { values: [{ value: omitted }] } })).toBe(false);
  });
});

describe('isMinifiedPlayerIdentifierEvent', () => {
  const widgetFrame = {
    function: 'La',
    filename: 'https://www.youtube.com/s/player/8c3fda2d/www-widgetapi.vflset/www-widgetapi.js',
  };

  it('matches the Error: La shape Sentry groups as JAVASCRIPT-NEXTJS-B', () => {
    expect(
      isMinifiedPlayerIdentifierEvent({
        exception: { values: [{ type: 'Error', value: 'La' }] },
      }),
    ).toBe(true);
    const err = new Error('La');
    err.stack = `Error: La\n    at La (${widgetFrame.filename}:1:1)`;
    expect(
      isMinifiedPlayerIdentifierEvent(
        { exception: { values: [{ type: 'Error', value: err.message }] } },
        { originalException: err },
      ),
    ).toBe(true);
  });

  it('matches an empty message whose crashing frame is the YouTube widget helper', () => {
    expect(
      isMinifiedPlayerIdentifierEvent({
        culprit: 'La',
        exception: {
          values: [
            {
              type: 'Error',
              value: '',
              stacktrace: { frames: [{ function: 'onReady', filename: '/_next/static/chunks/player.js' }, widgetFrame] },
            },
          ],
        },
      }),
    ).toBe(true);
  });

  it('does not drop a first-party TypeError that only called into the widget API', () => {
    const err = new TypeError("Cannot read properties of undefined (reading 'playVideo')");
    expect(
      isMinifiedPlayerIdentifierEvent(
        {
          exception: {
            values: [
              {
                type: 'TypeError',
                value: err.message,
                stacktrace: {
                  frames: [
                    widgetFrame,
                    { function: 'toggle', filename: 'https://www.vspodex.app/_next/static/chunks/app.js' },
                  ],
                },
              },
            ],
          },
        },
        { originalException: err },
      ),
    ).toBe(false);
  });

  it('does not drop a short identifier thrown from a first-party chunk', () => {
    const err = new Error('La');
    err.stack = "Error: La\n    at toggle (https://www.vspodex.app/_next/static/chunks/app.js:1:1)";
    expect(
      isMinifiedPlayerIdentifierEvent(
        {
          exception: {
            values: [
              {
                type: 'Error',
                value: err.message,
                stacktrace: {
                  frames: [{ function: 'toggle', filename: 'https://www.vspodex.app/_next/static/chunks/app.js' }],
                },
              },
            ],
          },
        },
        { originalException: err },
      ),
    ).toBe(false);
  });

  it('does not drop a real programming error with a long message and no player stack', () => {
    const err = new TypeError('Cannot read properties of undefined');
    expect(
      isMinifiedPlayerIdentifierEvent(
        { exception: { values: [{ type: 'TypeError', value: err.message }] } },
        { originalException: err },
      ),
    ).toBe(false);
  });
});

describe('CLIENT_PLAYER_DENY_URLS', () => {
  it('matches the YouTube widget API script loaded onto our origin', () => {
    const src = 'https://www.youtube.com/s/player/8c3fda2d/www-widgetapi.vflset/www-widgetapi.js';
    expect(CLIENT_PLAYER_DENY_URLS.some((pattern) => pattern.test(src))).toBe(true);
  });

  it('does not match first-party chunks', () => {
    expect(
      CLIENT_PLAYER_DENY_URLS.some((pattern) => pattern.test('https://www.vspodex.app/_next/static/chunks/app.js')),
    ).toBe(false);
  });
});

describe('isMinifiedEmbedPropertyEvent', () => {
  it('matches the TypeError reading M_ID shape Sentry groups as JAVASCRIPT-NEXTJS-D', () => {
    const err = new TypeError("Cannot read properties of undefined (reading 'M_ID')");
    expect(
      isMinifiedEmbedPropertyEvent(
        { exception: { values: [{ type: 'TypeError', value: err.message }] } },
        { originalException: err },
      ),
    ).toBe(true);
    expect(
      isMinifiedEmbedPropertyEvent({
        exception: { values: [{ type: 'TypeError', value: "Cannot read property 'M_ID' of undefined" }] },
      }),
    ).toBe(true);
  });

  it('matches the Safari wording for the same embed property', () => {
    expect(
      isMinifiedEmbedPropertyEvent({
        exception: {
          values: [{ type: 'TypeError', value: "undefined is not an object (evaluating 'a.M_ID')" }],
        },
      }),
    ).toBe(true);
  });

  it('does not drop a first-party TypeError on an ordinary property', () => {
    const play = new TypeError("Cannot read properties of undefined (reading 'playVideo')");
    expect(
      isMinifiedEmbedPropertyEvent(
        { exception: { values: [{ type: 'TypeError', value: play.message }] } },
        { originalException: play },
      ),
    ).toBe(false);
    const length = new TypeError("Cannot read properties of undefined (reading 'length')");
    expect(
      isMinifiedEmbedPropertyEvent(
        { exception: { values: [{ type: 'TypeError', value: length.message }] } },
        { originalException: length },
      ),
    ).toBe(false);
    expect(
      isMinifiedEmbedPropertyEvent(
        { exception: { values: [{ type: 'TypeError', value: 'Cannot read properties of undefined' }] } },
        { originalException: new TypeError('Cannot read properties of undefined') },
      ),
    ).toBe(false);
  });
});

describe('isAndroidWebViewBridgeEvent', () => {
  it('matches the Chromium WebView shape Sentry groups as JAVASCRIPT-NEXTJS-A', () => {
    const err = new Error('Error invoking postMessage: Java object is gone');
    expect(
      isAndroidWebViewBridgeEvent(
        { exception: { values: [{ type: 'Error', value: err.message }] } },
        { originalException: err },
      ),
    ).toBe(true);
  });

  it('matches on the event message even without originalException', () => {
    expect(
      isAndroidWebViewBridgeEvent({
        exception: { values: [{ value: 'Error invoking click: Java object is gone' }] },
      }),
    ).toBe(true);
  });

  it('does not drop a first-party Window.postMessage failure', () => {
    const err = new Error("Failed to execute 'postMessage' on 'Window': Invalid target origin");
    expect(
      isAndroidWebViewBridgeEvent(
        { exception: { values: [{ type: 'Error', value: err.message }] } },
        { originalException: err },
      ),
    ).toBe(false);
  });
});

describe('makeExpectedStallSampler', () => {
  it('keeps the first two handshake timeouts and drops the rest', () => {
    const allow = makeHandshakeTimeoutSampler(2);
    const event = {
      exception: { values: [{ value: 'write CONNECT_TIMEOUT pooler.example.test:6543' }] },
    };
    expect(allow(event)).toBe(true);
    expect(allow(event)).toBe(true);
    expect(allow(event)).toBe(false);
  });

  it('always drops watch containment; handshake and home stalls share one sampled budget', () => {
    const allow = makeExpectedStallSampler(2);
    const handshake = {
      exception: { values: [{ value: 'write CONNECT_TIMEOUT pooler.example.test:6543' }] },
    };
    const watch = {
      exception: { values: [{ type: 'WatchReadTimeoutError', value: 'Watch external lookup exceeded 8000ms' }] },
    };
    const home = {
      exception: { values: [{ type: 'HomeReadTimeoutError', value: 'Home feed exceeded 8000ms' }] },
    };
    expect(isExpectedStallEvent(handshake)).toBe(true);
    expect(isExpectedStallEvent(watch)).toBe(true);
    expect(isExpectedStallEvent(home)).toBe(true);
    expect(allow(watch)).toBe(false);
    expect(allow(watch)).toBe(false);
    expect(allow(handshake)).toBe(true);
    expect(allow(home)).toBe(true);
    expect(allow(handshake)).toBe(false);
    expect(allow(home)).toBe(false);
  });

  it('never drops a non-stall event', () => {
    const allow = makeExpectedStallSampler(1);
    const event = { exception: { values: [{ value: 'TypeError: boom' }] } };
    expect(allow(event)).toBe(true);
    expect(allow(event)).toBe(true);
  });

  it('counts a drizzle-wrapped CONNECT_TIMEOUT against the stall budget', () => {
    const allow = makeExpectedStallSampler(1);
    const cause = Object.assign(new Error('write CONNECT_TIMEOUT pooler.example.test:6543'), {
      code: 'CONNECT_TIMEOUT',
    });
    const wrapped = Object.assign(
      new Error('Failed query: select "stream"."id"\nparams:'),
      { cause },
    );
    const event = { exception: { values: [{ value: wrapped.message }] } };
    const hint = { originalException: wrapped };
    expect(isExpectedStallEvent(event, hint)).toBe(true);
    expect(allow(event, hint)).toBe(true);
    expect(allow(event, hint)).toBe(false);
  });
});
