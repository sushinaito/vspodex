/**
 * Failure modes under test (2026-09-30 stale-banner incident):
 *  - A quota-admission database deadline expires before the provider request
 *    is sent. Expected: the link gets one retry on the next tick instead of
 *    waiting a whole poll interval.
 *  - The same link fails the same way again. Expected: no second early retry;
 *    the ordinary cadence applies, so a sick database is not hammered.
 *  - Any other outcome (success, quota deferral, provider failure) ends the
 *    streak. Expected: the next deadline failure may retry early again, and a
 *    provider failure never retries early.
 *
 * Failure modes under test (2026-10-08 stale banner, after the D1 cutover):
 *  - The native D1 admission's own deadline expires. It was a plain Error, so
 *    none of the day's 238 admission deadlines got the early retry and
 *    five-minute channels went 15-22 minutes without a successful poll.
 *    Expected: the error the real D1 admission raises is recognised.
 *  - The D1 batch answers, but only after the bound. Expected: recognised too.
 *  - Shutdown aborts the admission. Expected: not a deadline, no early retry.
 *  - D1 answers after the deadline with a receipt that would authorize the
 *    request. Expected: the guarded provider request is never sent, so the
 *    early retry is the only attempt that reaches YouTube. The same receipt
 *    in time dispatches once (control).
 *  - Code that cancels on QueryDeadlineError (external-live) sees a D1
 *    deadline. Expected: unchanged behaviour, and the same log message.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryDeadlineError } from '@tsukimi/db';
import { createYouTubeAdmission, D1DeadlineError, withD1YouTubeCommit } from '@tsukimi/db/d1';
import { remoteD1Failure } from '@tsukimi/db/d1/remote';
import { YouTubeClient, youtubeQuotaDay } from '@tsukimi/platform';
import { createPollEarlyRetry, isDatabaseSideFailure, isTransientAdmissionFailure, isUnansweredDatabaseFailure } from './poll-early-retry';
import { remoteD1Error } from './remote-d1-failure-test-fixture';

const deadline = () => new QueryDeadlineError(1000);
/** A D1 binding whose batch never answers, as when a request is stuck before reaching the Worker. */
const silentBinding = {
  prepare: () => ({ bind: () => ({}) }),
  batch: () => new Promise<never>(() => {}),
};
const rejection = (promise: Promise<unknown>) => promise.then(() => { throw new Error('expected a rejection'); }, (err: unknown) => err);

describe('native D1 admission deadline', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('recognises the deadline the real D1 admission raises, and grants its early retry', async () => {
    vi.useFakeTimers();
    const admission = createYouTubeAdmission(silentBinding as never, 60_000);
    const pending = rejection(admission({ bucket: 'ordinary', keySuffix: 'abcdef', attempts: 1 }));
    await vi.advanceTimersByTimeAsync(1_000);
    const err = await pending;
    expect((err as Error).message).toBe('Database operation exceeded 1000ms');
    expect(isTransientAdmissionFailure(err)).toBe(true);
    expect(createPollEarlyRetry().grant('link', err)).toBe(true);
  });

  it('recognises a D1 answer that arrives after the bound', async () => {
    const err = await rejection(withD1YouTubeCommit(0, async () => 'late'));
    expect((err as Error).message).toBe('Database operation exceeded 0ms');
    expect(isTransientAdmissionFailure(err)).toBe(true);
  });

  it('does not treat a shutdown abort as a deadline', async () => {
    const controller = new AbortController();
    const pending = rejection(withD1YouTubeCommit(1_000, () => new Promise<never>(() => {}), controller.signal));
    controller.abort(new Error('shutdown'));
    expect(isTransientAdmissionFailure(await pending)).toBe(false);
  });

  /** The D1 batch reply of a committed admission whose receipt authorizes one request. */
  const authorizingReply = () => {
    const serverNowMs = Date.now(), day = youtubeQuotaDay(new Date(serverNowMs));
    const wire = JSON.stringify([false, serverNowMs, serverNowMs + 5_000, day, [day]]);
    return [{ success: true, results: [] }, { success: true, results: [{ wire, serverNowMs }] }, { success: true, results: [] }];
  };
  const clientOver = (batch: () => Promise<unknown>) => {
    const provider = vi.fn(async () => new Response('{}'));
    const client = new YouTubeClient({ apiKeys: ['key123'], fetch: provider, requireAdmission: true,
      beforeRequest: createYouTubeAdmission({ prepare: () => ({ bind: () => ({}) }), batch } as never, 60_000) });
    return { provider, call: () => client.callJson(client.buildUrl('/videos', { id: 'abcdefghijk' }), 'videos.list') };
  };
  // Midday Pacific, far from a quota-day rollover.
  const midday = new Date('2026-10-08T19:00:00Z');

  it('dispatches once when the same authorizing receipt arrives in time (control)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(midday);
    const { provider, call } = clientOver(async () => authorizingReply());
    await expect(call()).resolves.toEqual({});
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it('sends no provider request after an admission deadline, even when an authorizing receipt arrives late', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(midday);
    let answer!: (value: unknown) => void;
    const { provider, call } = clientOver(() => new Promise((resolve) => { answer = resolve; }));
    const pending = rejection(call());
    await vi.advanceTimersByTimeAsync(1_000);
    expect(isTransientAdmissionFailure(await pending)).toBe(true);
    answer(authorizingReply());
    await vi.advanceTimersByTimeAsync(1_000);
    expect(provider).not.toHaveBeenCalled();
  });

  it('stays distinct from QueryDeadlineError, so callers that cancel on it are unchanged', async () => {
    const err = await rejection(withD1YouTubeCommit(0, async () => 'late'));
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(QueryDeadlineError);
  });
});

describe('transient admission failure classification', () => {
  it('recognises a database deadline directly and through a wrapped cause', () => {
    expect(isTransientAdmissionFailure(deadline())).toBe(true);
    expect(isTransientAdmissionFailure(new Error('snapshot failed', { cause: deadline() }))).toBe(true);
  });

  it('does not treat provider, quota or unknown failures as transient', () => {
    expect(isTransientAdmissionFailure(new Error('provider down'))).toBe(false);
    expect(isTransientAdmissionFailure(Object.assign(new Error('quota'), { code: 'quota_exceeded' }))).toBe(false);
    expect(isTransientAdmissionFailure('Database operation exceeded 1000ms')).toBe(false);
    expect(isTransientAdmissionFailure(undefined)).toBe(false);
  });

  it('terminates on a cyclic cause chain', () => {
    const a = new Error('a'), b = new Error('b', { cause: a });
    (a as { cause?: unknown }).cause = b;
    expect(isTransientAdmissionFailure(b)).toBe(false);
  });
});

describe('early retry allowance', () => {
  it('grants one early retry per failure streak', () => {
    const retry = createPollEarlyRetry();
    expect(retry.grant('link', deadline())).toBe(true);
    expect(retry.grant('link', deadline())).toBe(false);
    // The refused failure took the ordinary cadence; the next streak starts over.
    expect(retry.grant('link', deadline())).toBe(true);
  });

  it('never grants a retry for a non-transient failure, and that failure ends the streak', () => {
    const retry = createPollEarlyRetry();
    expect(retry.grant('link', new Error('provider down'))).toBe(false);
    expect(retry.grant('link', deadline())).toBe(true);
    expect(retry.grant('link', new Error('provider down'))).toBe(false);
    expect(retry.grant('link', deadline())).toBe(true);
  });

  it('restores the allowance once the link settles', () => {
    const retry = createPollEarlyRetry();
    expect(retry.grant('link', deadline())).toBe(true);
    retry.settle('link');
    expect(retry.grant('link', deadline())).toBe(true);
  });

  it('tracks links independently', () => {
    const retry = createPollEarlyRetry();
    expect(retry.grant('a', deadline())).toBe(true);
    expect(retry.grant('b', deadline())).toBe(true);
    expect(retry.grant('a', deadline())).toBe(false);
  });

  it('refuses new early retries at capacity instead of forgetting consumed allowances', () => {
    const retry = createPollEarlyRetry(2);
    expect(retry.grant('a', deadline())).toBe(true);
    expect(retry.grant('b', deadline())).toBe(true);
    // Full: a new link takes the ordinary cadence.
    expect(retry.grant('c', deadline())).toBe(false);
    // The allowances already spent by a and b are still remembered.
    expect(retry.grant('a', deadline())).toBe(false);
    expect(retry.grant('b', deadline())).toBe(false);
  });

  // No link may receive two early retries in a row, whatever the rotation.
  const neverTwiceInARow = (retry: ReturnType<typeof createPollEarlyRetry>, links: string[], passes: number) => {
    const history = new Map<string, boolean[]>(links.map((id) => [id, []]));
    for (let pass = 0; pass < passes; pass += 1) {
      for (const id of links) history.get(id)!.push(retry.grant(id, deadline()));
    }
    for (const [id, grants] of history) {
      grants.forEach((granted, i) => {
        if (granted && grants[i + 1]) throw new Error(`${id} was granted two early retries in a row`);
      });
    }
    return history;
  };

  it('keeps the per-link bound when more links rotate than it can track', () => {
    const history = neverTwiceInARow(createPollEarlyRetry(2), ['a', 'b', 'c'], 5);
    expect([...history.values()].flat().filter(Boolean).length).toBeLessThanOrEqual(8);
  });

  it('keeps the per-link bound for a large rotation at the default capacity', () => {
    const links = Array.from({ length: 2001 }, (_, i) => `link-${i}`);
    neverTwiceInARow(createPollEarlyRetry(), links, 5);
  });

  it('alternates retry and ordinary cadence for a roster-sized rotation', () => {
    const links = Array.from({ length: 63 }, (_, i) => `link-${i}`);
    const history = neverTwiceInARow(createPollEarlyRetry(), links, 4);
    for (const grants of history.values()) expect(grants).toEqual([true, false, true, false]);
  });
});

describe('a database that could not answer (Oct 23)', () => {
  it('is a commit deadline on either backend, or a D1 remote call that never reached the database, bare or as a cause', async () => {
    const transport = await remoteD1Error('transport');
    expect(isUnansweredDatabaseFailure(new D1DeadlineError(1000))).toBe(true);
    expect(isUnansweredDatabaseFailure(deadline())).toBe(true);
    expect(isUnansweredDatabaseFailure(transport)).toBe(true);
    expect(isUnansweredDatabaseFailure(new Error('Failed query: SELECT 1', { cause: transport }))).toBe(true);
    expect(isUnansweredDatabaseFailure(await remoteD1Error('gateway'))).toBe(true);
  });
  // The bridge's own 503: a binding or transport fault that never reached D1
  // used to cross as 500 'database' and read as an answer (#1564).
  it('is the bridge reporting that D1 gave it no answer, bare or as a cause', async () => {
    const unreachable = await remoteD1Error('unreachable');
    expect(isUnansweredDatabaseFailure(unreachable)).toBe(true);
    expect(isUnansweredDatabaseFailure(new Error('Failed query: SELECT 1', { cause: unreachable }))).toBe(true);
  });
  it('is not a persistent storage error, a provider failure or a shutdown', () => {
    expect(isUnansweredDatabaseFailure(new Error('function reserve_external_refresh(unknown, integer, boolean) does not exist'))).toBe(false);
    expect(isUnansweredDatabaseFailure(new Error('Invalid refresh reservation acknowledgement'))).toBe(false);
    expect(isUnansweredDatabaseFailure(new Error('YouTube API error 503: backendError'))).toBe(false);
    expect(isUnansweredDatabaseFailure(new Error('shutdown'))).toBe(false);
  });
  // Oct 26: since #1561 a finish the database rejected (a trigger RAISE such
  // as the broadcast identity conflict) held its claim, and every 3-minute
  // lease paid for a fresh check: ~2,400 YouTube units a day per account.
  it('is not a D1 remote call the database answered and rejected, a refused request, or a copied message', async () => {
    const rejected = await remoteD1Error('database');
    expect(isUnansweredDatabaseFailure(rejected)).toBe(false);
    expect(isUnansweredDatabaseFailure(new Error('Failed query: INSERT …', { cause: rejected }))).toBe(false);
    expect(isUnansweredDatabaseFailure(await remoteD1Error('forbidden'))).toBe(false);
    expect(isUnansweredDatabaseFailure(new Error(rejected.message))).toBe(false);
  });
  it('is not a statement the database rejected with no fixed diagnosis', async () => {
    expect(isUnansweredDatabaseFailure(await remoteD1Error('undiagnosed'))).toBe(false);
  });
});

// The watchdog's question: would a restart meet the same failure? On D1 its
// probe rides the same bridge, so an answer proves nothing about the cause.
describe('a failure on the D1 side', () => {
  it('is any database that could not answer, bare or as a cause', async () => {
    const transport = await remoteD1Error('transport');
    expect(isDatabaseSideFailure(new D1DeadlineError(1000))).toBe(true);
    expect(isDatabaseSideFailure(transport)).toBe(true);
    expect(isDatabaseSideFailure(new Error('Failed query: SELECT 1', { cause: transport }))).toBe(true);
    expect(isDatabaseSideFailure(await remoteD1Error('gateway'))).toBe(true);
    expect(isDatabaseSideFailure(await remoteD1Error('unreachable'))).toBe(true);
  });
  it('is a statement D1 rejected with no fixed diagnosis, bare or as a cause', async () => {
    const undiagnosed = await remoteD1Error('undiagnosed');
    expect(isDatabaseSideFailure(undiagnosed)).toBe(true);
    expect(isDatabaseSideFailure(new Error('Failed query: SELECT 1', { cause: undiagnosed }))).toBe(true);
  });
  // A body lost on the way back is not local, and one such failure must not turn
  // a D1 streak local. It stays out of the unanswered set: external-live keeps its backoff.
  it('is an answer cut off on the way back, bare or as a cause', async () => {
    const cutOff = await remoteD1Error('cut-off');
    expect(remoteD1Failure(cutOff)).toMatchObject({ stage: 'decode' });
    expect(isDatabaseSideFailure(cutOff)).toBe(true);
    expect(isDatabaseSideFailure(new Error('Failed query: SELECT 1', { cause: cutOff }))).toBe(true);
    expect(isUnansweredDatabaseFailure(cutOff)).toBe(false);
  });
  it('is not a shared denial, the one definite business refusal', async () => {
    const denied = await remoteD1Error('shared-denied');
    expect(remoteD1Failure(denied)).toMatchObject({ stage: 'database', code: null });
    expect(isDatabaseSideFailure(denied)).toBe(false);
    expect(isDatabaseSideFailure(new Error('Failed query: UPDATE …', { cause: denied }))).toBe(false);
  });
  it('is not an error whose cause cannot be read, and never throws', () => {
    const unreadable = Object.defineProperty(new Error('wrapped'), 'cause', { get() { throw new Error('accessor'); } });
    expect(isDatabaseSideFailure(unreadable)).toBe(false);
  });
  it('is not a diagnosed refusal, a refused request, or an error with no receipt', async () => {
    const diagnosed = await remoteD1Error('database');
    expect(isDatabaseSideFailure(diagnosed)).toBe(false);
    expect(isDatabaseSideFailure(new Error('Failed query: INSERT …', { cause: diagnosed }))).toBe(false);
    expect(isDatabaseSideFailure(await remoteD1Error('forbidden'))).toBe(false);
    expect(isDatabaseSideFailure(new Error('plain'))).toBe(false);
    expect(isDatabaseSideFailure(new Error((await remoteD1Error('undiagnosed')).message))).toBe(false);
    expect(isDatabaseSideFailure(undefined)).toBe(false);
  });
  it('terminates on a cyclic cause chain', () => {
    const a = new Error('a'), b = new Error('b', { cause: a });
    (a as { cause?: unknown }).cause = b;
    expect(isDatabaseSideFailure(b)).toBe(false);
  });
});
