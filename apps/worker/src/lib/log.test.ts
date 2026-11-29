/**
 * Failure modes under test (Oct 29 `poll: channel transaction failed`):
 *  - drizzle keeps the driver error on `cause` and the logger printed only the
 *    wrapper, so the D1 receipt was never logged and a line could not say where
 *    the call failed. Expected: the first receipt on the cause chain is logged,
 *    and today's fields stay as they are.
 *  - A deadline line could not name its caller. Expected: the label on the error.
 *  - A cyclic or very long chain. Expected: the logger stops; it must never take
 *    the process down.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { D1DeadlineError } from '@tsukimi/db/d1';
import { attachD1TransportMeter } from './d1-transport-meter';
import { setD1FailureReader } from './d1-failure-reader';
import { log } from './log';
import { remoteD1Error } from './remote-d1-failure-test-fixture';

let lines: string[];
beforeEach(() => {
  lines = [];
  vi.spyOn(console, 'error').mockImplementation((line: string) => { lines.push(line); });
});
afterEach(() => { vi.restoreAllMocks(); });
const logged = (err: unknown) => {
  log.error('fixture', err);
  return JSON.parse(lines.at(-1)!) as Record<string, unknown>;
};
/** `depth` wrappers around `err`, so `err` sits that many cause links down. */
const wrapped = (err: Error, depth: number) => {
  let current = err;
  for (let i = 0; i < depth; i++) current = new Error(`wrapper ${i}`, { cause: current });
  return current;
};

describe('log.error', () => {
  beforeEach(() => { attachD1TransportMeter(); });

  it('adds no D1 fields until the D1 client is attached, as on PostgreSQL', async () => {
    setD1FailureReader(() => undefined);
    const line = logged(await remoteD1Error('database'));
    expect(Object.keys(line).filter((key) => key.startsWith('d1'))).toEqual([]);
  });

  it('keeps the fields of a plain Error and adds nothing', () => {
    const err = new Error('plain');
    const line = logged(err);
    expect(Object.keys(line).sort()).toEqual(['error', 'level', 'msg', 'stack', 'ts']);
    expect(line).toMatchObject({ level: 'error', msg: 'fixture', error: 'plain', stack: err.stack });
  });

  it('adds the receipt found on a cause, and keeps the wrapper as the error', async () => {
    const remote = await remoteD1Error('database');
    const line = logged(new Error('Failed query: SELECT 1', { cause: remote }));
    expect(line).toMatchObject({
      error: 'Failed query: SELECT 1', d1Stage: 'database', d1HttpStatus: 500,
      d1RequestId: expect.stringMatching(/^[0-9a-f-]{36}$/), d1Code: 'external_identity_unique',
    });
  });

  it('adds the receipt of an error logged bare, with nulls where a stage has none', async () => {
    expect(logged(await remoteD1Error('transport'))).toMatchObject({ d1Stage: 'transport', d1HttpStatus: null, d1Code: null });
  });

  it('uses the first receipt on the chain', async () => {
    const outer = await remoteD1Error('gateway');
    (outer as { cause?: unknown }).cause = await remoteD1Error('database');
    expect(logged(outer)).toMatchObject({ d1Stage: 'http', d1HttpStatus: 503, d1Code: null });
  });

  it('follows at most four cause links', async () => {
    const remote = await remoteD1Error('transport');
    expect(logged(wrapped(remote, 4))).toMatchObject({ d1Stage: 'transport' });
    expect(logged(wrapped(remote, 5))).not.toHaveProperty('d1Stage');
  });

  it('stops on a cyclic cause chain', () => {
    const a = new Error('a'), b = new Error('b', { cause: a });
    (a as { cause?: unknown }).cause = b;
    expect(logged(b)).toMatchObject({ error: 'b' });
    expect(logged(b)).not.toHaveProperty('d1Stage');
  });

  it('survives a cause accessor that throws', () => {
    const err = Object.defineProperty(new Error('hostile'), 'cause', { get() { throw new Error('accessor'); } });
    expect(logged(err)).toMatchObject({ error: 'hostile' });
  });

  it('adds the operation of a D1 deadline, and nothing for one with no label', () => {
    expect(logged(new Error('poll: tick failed', { cause: new D1DeadlineError(5000, 'poll') }))).toMatchObject({ d1Operation: 'poll' });
    expect(logged(new D1DeadlineError(5000))).not.toHaveProperty('d1Operation');
  });

  it('keeps the output of a value that is not an Error', () => {
    expect(logged({ status: 503 })).toMatchObject({ error: '{"status":503}' });
    expect(logged('down')).toMatchObject({ error: 'down' });
    const line = logged(undefined);
    expect(Object.keys(line).sort()).toEqual(['level', 'msg', 'ts']);
  });
});
