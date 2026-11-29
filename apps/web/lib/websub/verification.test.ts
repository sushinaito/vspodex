import { describe, it, expect } from 'vitest';
import { WEBSUB_LEASE_SECONDS, WEBSUB_VERIFY_WINDOW_MS } from '@tsukimi/db';
import {
  decideSubscribeVerification,
  normalizeWebsubMode,
  type SubscribeVerificationInput,
} from './verification';

const NOW = Date.UTC(2026, 6, 25, 12, 0, 0);

function input(over: Partial<SubscribeVerificationInput> = {}): SubscribeVerificationInput {
  return {
    knownChannel: true,
    lookupFailed: false,
    subscribeAttemptedAt: new Date(NOW - 60_000), // we asked a minute ago
    leaseSecondsRaw: String(WEBSUB_LEASE_SECONDS),
    now: NOW,
    ...over,
  };
}

describe('normalizeWebsubMode', () => {
  it('recognises the four spec modes', () => {
    expect(normalizeWebsubMode('subscribe')).toBe('subscribe');
    expect(normalizeWebsubMode('unsubscribe')).toBe('unsubscribe');
    expect(normalizeWebsubMode('denied')).toBe('denied');
  });

  it('folds case and surrounding whitespace', () => {
    // Folding can only move a value INTO unsubscribe, whose outcome (404 →
    // stay subscribed) is the safe one, so this cannot cost us a subscription.
    expect(normalizeWebsubMode(' UnSubScribe ')).toBe('unsubscribe');
    expect(normalizeWebsubMode('SUBSCRIBE')).toBe('subscribe');
  });

  it('absorbs anything unrecognised into `other` rather than guessing', () => {
    for (const raw of [null, '', '   ', 'unsub', 'subscribe2', 'publish', '../unsubscribe']) {
      expect(normalizeWebsubMode(raw)).toBe('other');
    }
  });

  it('NEVER maps an unrecognised mode to unsubscribe', () => {
    // Load-bearing: `unsubscribe` is the only mode the route answers with 404,
    // and a 404 the hub reads as a failed SUBSCRIBE verification makes it
    // hard-delete the subscription (Subscription.archive → STATE_TO_DELETE,
    // no retry). Only an exact match may reach that branch.
    for (const raw of ['sub', 'un-subscribe', 'unsubscribe-me', 'x', 'denied']) {
      expect(normalizeWebsubMode(raw)).not.toBe('unsubscribe');
    }
  });
});

describe('decideSubscribeVerification — trust gate', () => {
  it('records the lease when the renewer asked for it recently', () => {
    expect(decideSubscribeVerification(input({ leaseSecondsRaw: '86400' }))).toEqual({
      kind: 'record',
      expiresAt: new Date(NOW + 86400 * 1000),
    });
  });

  it('declines when we never asked', () => {
    expect(decideSubscribeVerification(input({ subscribeAttemptedAt: null }))).toEqual({
      kind: 'acknowledge',
      reason: 'unsolicited-subscribe',
    });
  });

  it('declines when our request is older than the verify window', () => {
    const stale = new Date(NOW - WEBSUB_VERIFY_WINDOW_MS - 1);
    expect(decideSubscribeVerification(input({ subscribeAttemptedAt: stale }))).toEqual({
      kind: 'acknowledge',
      reason: 'unsolicited-subscribe',
    });
  });

  it('accepts a request landing exactly on the window boundary', () => {
    const edge = new Date(NOW - WEBSUB_VERIFY_WINDOW_MS);
    expect(decideSubscribeVerification(input({ subscribeAttemptedAt: edge })).kind).toBe('record');
  });

  it('treats a future-dated stamp as fresh rather than throwing', () => {
    // Only reachable through clock skew — nothing user-controlled writes this
    // column — but the arithmetic should stay total.
    const skewed = new Date(NOW + 60_000);
    expect(decideSubscribeVerification(input({ subscribeAttemptedAt: skewed })).kind).toBe('record');
  });

  it('distinguishes a missing row from a failed lookup', () => {
    expect(decideSubscribeVerification(input({ knownChannel: false }))).toEqual({
      kind: 'acknowledge',
      reason: 'unknown-channel',
    });
    // A DB outage must not be logged as "unknown channel" — that is the shape
    // someone would alert on as a probing signal.
    expect(
      decideSubscribeVerification(input({ knownChannel: false, lookupFailed: true })),
    ).toEqual({ kind: 'acknowledge', reason: 'lookup-failed' });
  });

  it('never returns a reject — 404 on a subscribe would destroy the subscription', () => {
    const cases: Array<Partial<SubscribeVerificationInput>> = [
      {},
      { knownChannel: false },
      { lookupFailed: true },
      { subscribeAttemptedAt: null },
      { leaseSecondsRaw: null },
      { leaseSecondsRaw: 'garbage' },
    ];
    for (const over of cases) {
      expect(['record', 'acknowledge']).toContain(decideSubscribeVerification(input(over)).kind);
    }
  });
});

describe('decideSubscribeVerification — lease clamping', () => {
  it('clamps a lease longer than the one we requested', () => {
    // The forged-lease attack: a decade-long lease would sit outside the
    // renewer's 24h window forever, so the row would never be resubscribed.
    expect(decideSubscribeVerification(input({ leaseSecondsRaw: '315360000' }))).toEqual({
      kind: 'record',
      expiresAt: new Date(NOW + WEBSUB_LEASE_SECONDS * 1000),
    });
  });

  it('records null for a missing or unusable lease', () => {
    for (const leaseSecondsRaw of [null, '', '   ', 'garbage', '0', '-5', '1e9', '12.5']) {
      expect(decideSubscribeVerification(input({ leaseSecondsRaw }))).toEqual({
        kind: 'record',
        expiresAt: null,
      });
    }
  });

  it('rejects a digit-prefixed value instead of silently truncating it', () => {
    // parseInt would read this as 86400; a lease we cannot read cleanly is one
    // we should not act on.
    expect(decideSubscribeVerification(input({ leaseSecondsRaw: '86400junk' }))).toEqual({
      kind: 'record',
      expiresAt: null,
    });
  });

  it('tolerates surrounding whitespace on an otherwise valid lease', () => {
    expect(decideSubscribeVerification(input({ leaseSecondsRaw: ' 86400 ' }))).toEqual({
      kind: 'record',
      expiresAt: new Date(NOW + 86400 * 1000),
    });
  });
});
