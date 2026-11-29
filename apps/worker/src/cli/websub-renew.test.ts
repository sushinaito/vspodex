/**
 * Guard on the one relationship the renewer's correctness rests on.
 *
 * RENEW_WINDOW_MS was 24 hours, picked against a lease we assumed was 5 days.
 * YouTube grants ~22.5 hours, so the window was WIDER than the lease and every
 * subscription matched "expiring soon" on every run. That read as working —
 * leases were always fresh — while actually giving each lease exactly one
 * renewal attempt in its life, 40 minutes before it expired.
 *
 * The failure mode is silent in both directions, which is why it is asserted
 * here rather than left to a comment.
 */
import { describe, it, expect } from 'vitest';
import {
  RENEW_WINDOW_MS,
  OBSERVED_LEASE_MS,
} from './websub-renew';
import { WEBSUB_VERIFY_WINDOW_MS } from '@tsukimi/db';

describe('websub renew window', () => {

  it('leaves at least a third of the lease as margin', () => {
    // The point of the window is retry opportunities before expiry. Too close
    // to the lease length and there is no room left for them.
    expect(OBSERVED_LEASE_MS - RENEW_WINDOW_MS).toBeGreaterThan(OBSERVED_LEASE_MS / 3);
  });

  it('is wide enough for several retries at the backoff floor', () => {
    // A row whose verification never lands is re-POSTed no faster than
    // RETRY_BACKOFF_MS (= the verify window). The renew window has to hold
    // more than one of those or a single hub hiccup costs the lease.
    expect(RENEW_WINDOW_MS / WEBSUB_VERIFY_WINDOW_MS).toBeGreaterThanOrEqual(4);
  });
});
