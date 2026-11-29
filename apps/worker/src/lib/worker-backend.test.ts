import { afterEach, describe, expect, it, vi } from 'vitest';
import { selectWorkerBackend } from './worker-backend';
// The D1 client uses a dedicated keep-alive fetch; route it back to the global
// fetch here so these tests keep intercepting every remote attempt.
const d1Fetch = vi.hoisted(() => ({ created: 0, used: 0 }));
vi.mock('./d1-fetch', () => ({ createD1Fetch: () => {
  d1Fetch.created += 1;
  return (...args: Parameters<typeof fetch>) => { d1Fetch.used += 1; return globalThis.fetch(...args); };
} }));
import { CURSOR_REVIEW_PROTOCOL, CursorReportOnly } from '../review/cursor-contracts';
import { SCHEDULED_REVIEW_PROTOCOL } from '../review/scheduled-contracts';

const native = { WORKER_DATABASE_BACKEND: 'd1', D1_WORKER_URL: 'https://local.example/api/internal/d1',
  D1_WORKER_SECRET: 'a'.repeat(64), D1_WORKER_NAMESPACE: 'fixture', D1_IMPORT_SNAPSHOT_ID: 'fixture' };
const mutate = { protocol: SCHEDULED_REVIEW_PROTOCOL, operation: 'mutate', mutations: [{ table: 'stream_classification', operation: 'update',
  key: { stream_id: '00000000-0000-4000-8000-000000000001' }, values: { stream_type: 'game' }, expected: { stream_type: 'other' } }] } as const;
afterEach(() => { vi.unstubAllGlobals(); });

describe('REVIEW_NATIVE_WRITES process selection', () => {
  it.each([[undefined, 'off'], ['', 'off'], ['off', 'off'], ['on', 'on'], ['report-only', 'report-only'], ['ON', 'invalid'], ['true', 'invalid'], ['1', 'invalid'],
    ['yes', 'invalid'], ['write', 'invalid'], [' on', 'invalid'], ['REPORT-ONLY', 'invalid'], ['report_only', 'invalid']] as const)('D1 mode with %j opens reviewer writes only for exactly on', async (value, writes) => {
    const network = vi.fn(async () => { throw new Error('fixture: no network'); });
    vi.stubGlobal('fetch', network);
    const runtime = selectWorkerBackend({ ...native, ...(value === undefined ? {} : { REVIEW_NATIVE_WRITES: value }) })!;
    const open = writes === 'on', ready = open || writes === 'report-only';
    expect(await runtime.batchReviewer.call({ protocol: CURSOR_REVIEW_PROTOCOL, operation: 'capabilities' }))
      .toMatchObject({ mode: open ? 'write' : 'report-only', ready });
    expect(await runtime.scheduledReviewer.call({ protocol: SCHEDULED_REVIEW_PROTOCOL, operation: 'capabilities' }))
      .toMatchObject({ mode: open ? 'write' : 'report-only', ready });
    expect(network).not.toHaveBeenCalled();
    const outcome = await runtime.scheduledReviewer.call(mutate as never).then(() => null, (error: unknown) => error);
    if (open) {
      expect(outcome).not.toBeInstanceOf(CursorReportOnly);
      expect(network).toHaveBeenCalledTimes(1);
    } else {
      expect(outcome).toBeInstanceOf(CursorReportOnly);
      expect(network).not.toHaveBeenCalled();
    }
    expect(runtime.reviewerStatus()).toEqual({ writes, ready });
  });

  it('PostgreSQL mode never reads REVIEW_NATIVE_WRITES', () => {
    for (const env of [{ REVIEW_NATIVE_WRITES: 'on' }, { REVIEW_NATIVE_WRITES: 'not-a-setting' },
      { WORKER_DATABASE_BACKEND: 'postgres', REVIEW_NATIVE_WRITES: 'on' }, { WORKER_DATABASE_BACKEND: '', REVIEW_NATIVE_WRITES: 'ON' }]) {
      expect(selectWorkerBackend(env)).toBeUndefined();
    }
  });
});

// Worker request meter (R6): only the D1 backend attaches the meter.
describe('D1 transport meter wiring', () => {
  it('PostgreSQL mode attaches no meter: producer labels stay plain calls', async () => {
    vi.resetModules();
    const backend = await import('./worker-backend');
    const meter = await import('./d1-transport-meter');
    expect(backend.selectWorkerBackend({})).toBeUndefined();
    expect(meter.withD1Label('poll', () => meter.currentD1Label())).toBeUndefined();
  });

  it('D1 mode counts each remote attempt once under the producer label, including a failed one', async () => {
    vi.resetModules();
    const backend = await import('./worker-backend');
    const meter = await import('./d1-transport-meter');
    const network = vi.fn(async () => { throw new Error('fixture: no network'); });
    vi.stubGlobal('fetch', network);
    const runtime = backend.selectWorkerBackend(native)!;
    expect(await meter.withD1Label('probe', () => runtime.databaseReachable())).toBe(false);
    expect(network).toHaveBeenCalledTimes(1);
    expect(meter.d1TransportMeter.snapshot().labels.probe).toMatchObject({ requests: 1, statements: 1, failures: 1 });
  });
});

describe('D1 keep-alive fetch wiring', () => {
  it('D1 mode sends every remote request through one dedicated keep-alive fetch', async () => {
    const network = vi.fn(async () => { throw new Error('fixture: no network'); });
    vi.stubGlobal('fetch', network);
    const created = d1Fetch.created, used = d1Fetch.used;
    const runtime = selectWorkerBackend(native)!;
    expect(d1Fetch.created - created).toBe(1);
    expect(await runtime.databaseReachable()).toBe(false);
    expect(d1Fetch.used - used).toBe(network.mock.calls.length);
    expect(network).toHaveBeenCalled();
  });

  it('PostgreSQL mode creates no D1 fetch', () => {
    const created = d1Fetch.created;
    expect(selectWorkerBackend({})).toBeUndefined();
    expect(d1Fetch.created).toBe(created);
  });
});
