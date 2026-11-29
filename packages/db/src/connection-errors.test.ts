import { describe, expect, it } from 'vitest';

import { isConnectionError, isHandshakeError } from './connection-errors';

function postgresConnectTimeout(): Error {
  // postgres.js `Errors.connection` shape: message is always
  // `write <CODE> host:port`, with code/errno set to the identifier.
  return Object.assign(new Error('write CONNECT_TIMEOUT pooler.example.test:6543'), {
    code: 'CONNECT_TIMEOUT',
    errno: 'CONNECT_TIMEOUT',
  });
}

function drizzleQueryError(cause: Error): Error {
  // drizzle-orm 0.45 `DrizzleQueryError`: wrapper message is the SQL,
  // driver failure is `cause`. Matches Sentry JAVASCRIPT-NEXTJS-7.
  return Object.assign(
    new Error(
      'Failed query: select "stream"."id", "stream"."platform", "stream"."platform_video_id"\nparams:',
    ),
    { cause },
  );
}

describe('isHandshakeError', () => {
  it('matches the postgres.js CONNECT_TIMEOUT shape Sentry groups on', () => {
    expect(isHandshakeError(postgresConnectTimeout())).toBe(true);
  });

  it('matches code or errno independently for pre-dispatch failures', () => {
    expect(isHandshakeError({ code: 'EAUTHTIMEOUT' })).toBe(true);
    expect(isHandshakeError({ errno: 'ECONNREFUSED' })).toBe(true);
  });

  it('does not match ambiguous post-connect failures', () => {
    expect(isHandshakeError({ code: 'ECONNRESET' })).toBe(false);
    expect(isHandshakeError({ code: 'EPIPE' })).toBe(false);
    expect(isHandshakeError({ code: 'ETIMEDOUT' })).toBe(false);
    expect(isHandshakeError({ code: 'CONNECTION_CLOSED' })).toBe(false);
    expect(isHandshakeError({ code: 'CONNECTION_ENDED' })).toBe(false);
    expect(isHandshakeError({ code: 'CONNECTION_DESTROYED' })).toBe(false);
  });

  it('does not match query-level failures', () => {
    expect(isHandshakeError(new Error('canceling statement due to statement timeout'))).toBe(
      false,
    );
    expect(isHandshakeError({ code: '23505' })).toBe(false);
    expect(isHandshakeError('CONNECT_TIMEOUT')).toBe(false);
    expect(isHandshakeError(null)).toBe(false);
  });

  it('matches CONNECT_TIMEOUT after a DrizzleQueryError wrap', () => {
    expect(isHandshakeError(drizzleQueryError(postgresConnectTimeout()))).toBe(true);
  });

  it('does not treat a drizzle-wrapped constraint error as a handshake', () => {
    expect(
      isHandshakeError(
        drizzleQueryError(
          Object.assign(new Error('duplicate key value violates unique constraint'), {
            code: '23505',
          }),
        ),
      ),
    ).toBe(false);
  });
});

describe('isConnectionError', () => {
  it('includes handshake and post-connect transport failures', () => {
    expect(isConnectionError(postgresConnectTimeout())).toBe(true);
    expect(isConnectionError({ code: 'ECONNRESET' })).toBe(true);
    expect(isConnectionError({ errno: 'CONNECTION_CLOSED' })).toBe(true);
  });

  it('does not match query-level failures', () => {
    expect(isConnectionError({ code: '57014' })).toBe(false);
    expect(isConnectionError(new Error('duplicate key value violates unique constraint'))).toBe(
      false,
    );
  });

  it('matches a drizzle-wrapped CONNECT_TIMEOUT', () => {
    expect(isConnectionError(drizzleQueryError(postgresConnectTimeout()))).toBe(true);
  });
});

// These safeguards arrived after the original PR and must survive its rebase.
describe('pre-dispatch authentication timeout safety', () => {
  const marked = { code: '08006', postgres_js_pre_dispatch: true, severity_local: 'FATAL',
    message: '(EAUTHTIMEOUT) timeout while waiting for message' };
  it('retains only the exact marked pre-dispatch case', () => {
    expect(isHandshakeError(marked)).toBe(true);
    expect(isHandshakeError({ ...marked, postgres_js_pre_dispatch: false })).toBe(false);
    expect(isHandshakeError({ ...marked, severity_local: 'ERROR' })).toBe(false);
    expect(isHandshakeError({ ...marked, message: 'connection failure' })).toBe(false);
  });
  it('never promotes wrapped post-connect errors to handshake-safe retries', () => {
    const wrapped = drizzleQueryError(Object.assign(new Error('connection closed'), { code: 'CONNECTION_CLOSED' }));
    expect(isConnectionError(wrapped)).toBe(true);
    expect(isHandshakeError(wrapped)).toBe(false);
    expect(isHandshakeError({ cause: { code: '08006' } })).toBe(false);
  });
  it('bounds cause traversal and tolerates a cycle', () => {
    const cycle: { cause?: unknown } = {}; cycle.cause = cycle;
    expect(isConnectionError(cycle)).toBe(false);
    let nested: unknown = { code: 'CONNECT_TIMEOUT' };
    for (let i = 0; i < 4; i++) nested = { cause: nested };
    expect(isHandshakeError(nested)).toBe(false);
  });
});
