import { describe, it, expect } from 'vitest';
import {
  mapCandidateRow,
  pickAttemptModel,
  type RawCandidateRow,
} from '../lib/classify/candidates';
import { sweepDue } from '../lib/classify/tick';

/**
 * Regression for the `pickCandidates` raw-SQL timestamp bug: commit c59fa02
 * rewrote the candidate query from a Drizzle typed `.select()` to
 * `db.execute(sql`...`)`, which (postgres-js) returns timestamp columns as
 * STRINGS, not `Date`. The row was still cast as `Date`, so downstream
 * `buildUserPrompt`'s `args.scheduledStartAt?.toISOString()` threw
 * `TypeError: ... .toISOString is not a function` on every classify tick.
 *
 * `mapCandidateRow` coerces the four timestamp fields back to `Date`.
 */
describe('mapCandidateRow', () => {
  const baseRow: RawCandidateRow = {
    id: 'stream-1',
    channelId: 'channel-1',
    title: 'Test stream',
    description: null,
    gameNameRaw: null,
    scheduledStartAt: '2026-05-29T00:00:00.000Z',
    actualStartAt: '2026-05-29T01:00:00.000Z',
    actualEndAt: '2026-05-29T02:00:00.000Z',
    status: 'ended',
    createdAt: '2026-05-28T23:00:00.000Z',
    thumbnailUrl: null,
    hostName: 'Host',
    hostSlug: 'host',
    tier: 2,
  };

  it('coerces string timestamps to Date instances whose toISOString() works', () => {
    const mapped = mapCandidateRow(baseRow);

    expect(mapped.scheduledStartAt).toBeInstanceOf(Date);
    expect(mapped.actualStartAt).toBeInstanceOf(Date);
    expect(mapped.actualEndAt).toBeInstanceOf(Date);
    expect(mapped.createdAt).toBeInstanceOf(Date);

    // The exact failure mode from prod: this call used to throw.
    expect(mapped.scheduledStartAt?.toISOString()).toBe('2026-05-29T00:00:00.000Z');
    expect(mapped.actualStartAt?.toISOString()).toBe('2026-05-29T01:00:00.000Z');
    expect(mapped.actualEndAt?.toISOString()).toBe('2026-05-29T02:00:00.000Z');
    expect(mapped.createdAt.toISOString()).toBe('2026-05-28T23:00:00.000Z');
  });

  it('preserves null timestamps as null (scheduled stream, no actual times)', () => {
    const mapped = mapCandidateRow({
      ...baseRow,
      status: 'scheduled',
      scheduledStartAt: '2026-05-29T00:00:00.000Z',
      actualStartAt: null,
      actualEndAt: null,
    });

    expect(mapped.scheduledStartAt).toBeInstanceOf(Date);
    expect(mapped.actualStartAt).toBeNull();
    expect(mapped.actualEndAt).toBeNull();
    expect(mapped.createdAt).toBeInstanceOf(Date);
  });

  it('passes non-timestamp fields through unchanged', () => {
    const mapped = mapCandidateRow(baseRow);

    expect(mapped.id).toBe('stream-1');
    expect(mapped.channelId).toBe('channel-1');
    expect(mapped.title).toBe('Test stream');
    expect(mapped.status).toBe('ended');
    expect(mapped.hostName).toBe('Host');
    expect(mapped.hostSlug).toBe('host');
    expect(mapped.tier).toBe(2);
  });
});

/**
 * Regression for the 2026-07 Supabase egress overage: the post-loop sweeps
 * (reverse-mention + collab-overlap) re-read every live+scheduled stream's
 * full description on EVERY ~5s classify tick — ~0.5GB/day of DB egress
 * while the daemon was up. `sweepDue` is the throttle predicate gating
 * `runPostLoopSweeps` to one pass per interval.
 */
describe('sweepDue', () => {
  it('is due on the first tick of a fresh process (lastSweep = 0)', () => {
    expect(sweepDue(1_753_000_000_000, 0, 180_000)).toBe(true);
  });

  it('is not due again inside the interval', () => {
    const last = 1_000_000;
    expect(sweepDue(last + 179_999, last, 180_000)).toBe(false);
  });

  it('is due once the interval has fully elapsed', () => {
    const last = 1_000_000;
    expect(sweepDue(last + 180_000, last, 180_000)).toBe(true);
  });

  it('interval 0 restores sweep-every-tick behaviour', () => {
    const last = 1_000_000;
    expect(sweepDue(last, last, 0)).toBe(true);
  });
});

/**
 * The block guard writes `(stream_id, model)` rows and `pickCandidates` reads
 * them back filtered on one model name. Those two have to be the SAME model or
 * the guard silently does nothing: on a run where the primary's daily bucket is
 * already exhausted, `classifyStreamWithLLM` never calls the primary at all, so
 * filtering candidates on the primary lets a stream the FALLBACK has already
 * refused come back round and burn another fallback request.
 */
describe('pickAttemptModel', () => {
  const exhausted = (...models: string[]) => (m: string) => models.includes(m);

  it('uses the primary when it has quota left', () => {
    expect(pickAttemptModel('gemini', 'gemma', exhausted())).toBe('gemini');
  });

  it('uses the fallback once the primary is daily-exhausted', () => {
    expect(pickAttemptModel('gemini', 'gemma', exhausted('gemini'))).toBe('gemma');
  });

  it('stays on the primary when no fallback is configured', () => {
    // STREAM_CLASSIFY_FALLBACK_MODEL="" disables the secondary attempt. With
    // both models exhausted the tick short-circuits before any request, so
    // naming the primary here costs nothing.
    expect(pickAttemptModel('gemini', '', exhausted('gemini'))).toBe('gemini');
    expect(pickAttemptModel('gemini', null, exhausted('gemini'))).toBe('gemini');
    expect(pickAttemptModel('gemini', undefined, exhausted('gemini'))).toBe('gemini');
  });

  it('stays on the primary when the fallback is the same model', () => {
    expect(pickAttemptModel('gemini', 'gemini', exhausted('gemini'))).toBe('gemini');
  });
});
