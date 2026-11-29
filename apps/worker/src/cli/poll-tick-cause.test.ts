/**
 * What a failed tick tells the watchdog (poll-monitor.ts). On native D1 a failure
 * from the database side is reported as 'database', because a restart would meet
 * the same failure; anything else is 'local'. PostgreSQL reports 'local' even for
 * a deadline: its probe opens a fresh connection and still tells the two apart.
 */
import { afterEach, expect, it, vi } from 'vitest';
import { QueryDeadlineError } from '@tsukimi/db';
import { D1DeadlineError } from '@tsukimi/db/d1';
import { remoteD1Error } from '../lib/remote-d1-failure-test-fixture';

const stubs = vi.hoisted(() => ({ openTick: vi.fn(), drain: vi.fn() }));
vi.mock('../lib/db', () => ({ db: () => ({ select: stubs.drain }) }));
vi.mock('../lib/poll-runtime', () => ({ assertNativePollRuntime: vi.fn() }));
vi.mock('../lib/youtube-quota-runtime', () => ({ installWorkerYouTubeQuotaRuntime: vi.fn() }));
vi.mock('../lib/youtube-status', () => ({
  runYouTubeStatusLoop: (signal: AbortSignal) => new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true })),
}));
vi.mock('../lib/log', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }, sleep: async () => undefined }));

import { runPoll } from './poll';

const nativeRuntime = {
  storage: 'd1', poll: { openTick: stubs.openTick }, classifier: { drainDemandWrites: async () => {} }, repair: {}, status: {}, quota: { drain: async () => {} },
};
/** One tick: what it reported to the watchdog. */
async function failedTick(runtime?: typeof nativeRuntime) {
  const ctrl = new AbortController();
  const finished: unknown[][] = [];
  await runPoll({ signal: ctrl.signal, runtime, observer: {
    tickStarted() {}, phaseChanged() {},
    tickFinished(...args: unknown[]) { finished.push(args); ctrl.abort(); },
  } } as never);
  return finished;
}

afterEach(() => { vi.unstubAllEnvs(); });

it.each([
  ['a connection failure', () => remoteD1Error('transport')],
  ['a D1 with no answer for the bridge', () => remoteD1Error('unreachable')],
  ['an undiagnosed refusal inside a query error', async () => new Error('Failed query: SELECT 1', { cause: await remoteD1Error('undiagnosed') })],
  ['a D1 deadline', async () => new D1DeadlineError(2000)],
  ['an answer cut off on the way back', () => remoteD1Error('cut-off')],
])('a native tick reports %s as database', async (_label, failure) => {
  vi.stubEnv('STREAM_CLASSIFY_ENABLED', 'false');
  stubs.openTick.mockRejectedValueOnce(await failure());
  expect(await failedTick(nativeRuntime)).toEqual([[false, 'database']]);
});

it.each([
  ['a diagnosed refusal', () => remoteD1Error('database')],
  ['a shared denial', () => remoteD1Error('shared-denied')],
  ['an error with no receipt', async () => new Error('bug')],
  ['an error whose cause cannot be read, without ending the loop', async () => Object.defineProperty(new Error('wrapped'), 'cause', { get() { throw new Error('accessor'); } })],
])('a native tick reports %s as local', async (_label, failure) => {
  vi.stubEnv('STREAM_CLASSIFY_ENABLED', 'false');
  stubs.openTick.mockRejectedValueOnce(await failure());
  expect(await failedTick(nativeRuntime)).toEqual([[false, 'local']]);
});

it('a PostgreSQL tick reports a query deadline as local', async () => {
  vi.stubEnv('STREAM_CLASSIFY_ENABLED', 'false');
  stubs.drain.mockImplementationOnce(() => { throw new QueryDeadlineError(1000); });
  expect(await failedTick()).toEqual([[false, 'local']]);
});
