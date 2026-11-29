/**
 * Failure modes under test (the #1564 forward-fix). Isolated from workerd: only
 * a fake binding can fail before D1 answers. Each case runs the real client
 * against the real handler.
 *  - A binding or transport fault, or a D1 that could not run the statement
 *    (overloaded, with or without the D1_ERROR prefix). It reported 500
 *    'database', which callers read as a refusal. Expected: 503 'unreachable',
 *    which the client records as stage 'http', so callers treat it as unanswered.
 *  - D1 ran a statement and refused it. Expected: still 500, 'database' (with a
 *    fixed diagnostic only for a known trigger) or 'shared-denied'.
 *  - The bridge logged nothing, so 1,663 bridge 500s in 23 days could not be
 *    split by cause. Expected: one fixed-field line per fault, none for an
 *    answer, never SQL, params or native text, and a per-isolate cap so that an
 *    outage cannot turn into a log bill.
 *  - A result the bridge could not return was labelled stage 'database' though
 *    the database had answered. Expected: stage 'result'.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRemoteD1, remoteD1Failure } from './remote';
import { D1_REMOTE_BYTES } from './remote-protocol';
import { handleRemoteD1Request, type RemoteD1Environment } from './remote-handler';

const url = 'https://staging.vspodex.app/api/internal/d1', namespace = 'local-test', secret = 'a'.repeat(64);
type Binding = NonNullable<RemoteD1Environment['APP_DB']>;
const environment = (binding: Binding): RemoteD1Environment => ({
  APP_DB: binding, D1_WORKER_ENABLED: '1', D1_WORKER_SECRET: secret, D1_WORKER_ORIGIN: 'https://staging.vspodex.app', D1_WORKER_NAMESPACE: namespace,
});
/** A binding whose statements answer with what `answer` returns or throws. */
const answering = (answer: () => unknown) => ({ prepare: () => ({ bind: () => ({ all: async () => answer() }) }), batch: async () => answer() }) as unknown as Binding;
const raising = (message: string) => answering(() => { throw new Error(message); });

/** One failed read through both ends: what the bridge sent and what the client kept. */
async function read(binding: Binding, run = (db: ReturnType<typeof createRemoteD1>) => db.prepare("SELECT ? AS 'private-sql'").bind('private-param').all() as Promise<unknown>) {
  let response!: Response, requestId!: string | null;
  const client = createRemoteD1({ url, namespace, secret, fetch: async (target, init) => {
    const request = new Request(target, init);
    requestId = request.headers.get('x-d1-request-id');
    response = await handleRemoteD1Request(request, environment(binding));
    return response.clone();
  } });
  const error: unknown = await run(client).then(() => { throw new Error('expected a rejection'); }, (err: unknown) => err);
  return { status: response.status, body: await response.json() as Record<string, unknown>, receipt: remoteD1Failure(error), requestId };
}

it('refuses an oversized declared request before reading any bytes or running D1', async () => {
  const execute = vi.fn();
  const request = new Request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': String(D1_REMOTE_BYTES + 1),
      'x-d1-request-id': crypto.randomUUID(),
      'x-d1-namespace': namespace,
      'x-d1-issued-at': String(Date.now()),
    },
    body: 'unread',
  });
  const read = vi.spyOn(request.body!, 'getReader');
  const response = await handleRemoteD1Request(request, environment(answering(execute)));
  expect(response.status).toBe(413);
  expect(await response.json()).toMatchObject({ error: 'body', ok: false });
  expect(read).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
});

describe('bridge classification of a failed statement', () => {
  it.each([
    ['a binding fault', 'Network connection lost'],
    ['overload with the D1_ERROR prefix', 'D1_ERROR: D1 DB is overloaded. Requests queued for too long.'],
    ['overload without the prefix', 'D1 DB is overloaded. Requests queued for too long.'],
    ['a D1 fault that names no SQLite class', 'D1_ERROR: Network connection lost.'],
    ['an internal D1 error', 'D1_ERROR: internal error; reference = abc123'],
    ['a bind that never ran', "D1_TYPE_ERROR: Type 'object' not supported for value '[object Object]'"],
  ])('answers 503 unreachable for %s', async (_label, message) => {
    const { status, body, receipt } = await read(raising(message));
    expect(status).toBe(503);
    expect(body).toMatchObject({ ok: false, error: 'unreachable' });
    expect(body).not.toHaveProperty('diagnostic');
    expect(receipt).toMatchObject({ stage: 'http', httpStatus: 503, code: null });
  });

  it('answers 503 unreachable for a thrown value that is not an Error', async () => {
    const { status, body } = await read(answering(() => { throw 'down'; }));
    expect(status).toBe(503);
    expect(body).toMatchObject({ error: 'unreachable' });
  });

  it('keeps 500 database, with no diagnostic, for a statement D1 refused', async () => {
    const { status, body, receipt } = await read(raising('D1_ERROR: UNIQUE constraint failed: x: SQLITE_CONSTRAINT'));
    expect(status).toBe(500);
    expect(body).toMatchObject({ ok: false, error: 'database' });
    expect(body).not.toHaveProperty('diagnostic');
    expect(receipt).toMatchObject({ stage: 'database', httpStatus: 500, code: null });
  });

  it('keeps the shared-denied refusal', async () => {
    const { status, body } = await read(raising('D1_ERROR: app_youtube_feature_shared_denied: SQLITE_CONSTRAINT'));
    expect(status).toBe(500);
    expect(body).toMatchObject({ error: 'shared-denied' });
  });

  it('keeps a known trigger refusal as 500 database with its fixed code', async () => {
    const { status, body, receipt } = await read(raising('D1_ERROR: review_claude_usage_denied: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)'));
    expect(status).toBe(500);
    expect(body).toMatchObject({ error: 'database', diagnostic: 'review_claude_usage_denied' });
    expect(receipt).toMatchObject({ stage: 'database', httpStatus: 500, code: 'review_claude_usage_denied' });
  });
});

describe('a result the bridge could not return', () => {
  it('reports stage result, not database, and stays answered', async () => {
    const { status, body, receipt } = await read(answering(() => ({ success: false })));
    expect(status).toBe(500);
    expect(body).toMatchObject({ error: 'result' });
    expect(receipt).toMatchObject({ stage: 'result', httpStatus: 500, code: null });
  });
});

describe('bridge fault line', () => {
  const meta = { rows_read: 0, rows_written: 0, changes: 0, size_after: 0, duration: 0, last_row_id: 0 };
  const oversized = () => ({ success: true, meta, results: [{ value: 'x'.repeat(4 * 1024 * 1024) }] });
  const shape = { event: 'd1.bridge.fault', mode: 'all', statements: 1, diagnostic: null };
  // Ahead of the real clock, which the earlier tests' faults started counting on.
  let lines: string[], minute = Date.parse('2099-01-01T00:00:00Z');
  const parsed = () => lines.map(line => JSON.parse(line) as Record<string, unknown>);
  beforeEach(() => {
    // Each test starts its own minute: the cap is per isolate, and so per test file.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(minute += 120_000);
    lines = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => { lines.push(line); });
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it.each([
    ['an unreachable D1', 'Network connection lost', { status: 503, kind: 'unreachable', sqlite: null, overload: false }],
    ['an overload with the prefix', 'D1_ERROR: D1 DB is overloaded. Requests queued for too long.', { status: 503, kind: 'unreachable', sqlite: null, overload: true }],
    ['an overload without the prefix', 'D1 DB is overloaded. Requests queued for too long.', { status: 503, kind: 'unreachable', sqlite: null, overload: true }],
    ['an undiagnosed refusal', 'D1_ERROR: UNIQUE constraint failed: private-table: SQLITE_CONSTRAINT', { status: 500, kind: 'database', sqlite: 'SQLITE_CONSTRAINT', overload: false }],
    ['an extended SQLite code, as its class', 'D1_ERROR: UNIQUE constraint failed: private-table: SQLITE_CONSTRAINT_PRIMARYKEY', { status: 500, kind: 'database', sqlite: 'SQLITE_CONSTRAINT', overload: false }],
    ['a SQLite-shaped word that is no class', 'D1_ERROR: SQLITE_PRIVATE_VALUE', { status: 500, kind: 'database', sqlite: null, overload: false }],
  ])('writes one line of exactly the fixed fields for %s', async (_label, message, fields) => {
    const { requestId } = await read(raising(message));
    expect(lines).toHaveLength(1);
    expect(parsed()[0]).toStrictEqual({ ...shape, requestId, ...fields });
    expect(lines[0]).not.toMatch(/private/);
  });

  it('writes one line, with no native text, for a result that could not be returned', async () => {
    const { requestId } = await read(answering(() => ({ success: false, error: 'private-native-text' })));
    expect(parsed()).toStrictEqual([{ ...shape, requestId, status: 500, kind: 'result', sqlite: null, overload: false }]);
  });

  it('writes one line for an oversized result', async () => {
    const { requestId } = await read(answering(oversized));
    expect(parsed()).toStrictEqual([{ ...shape, requestId, status: 413, kind: 'result-size', sqlite: null, overload: false }]);
  });

  it('counts the statements of a batch', async () => {
    await read(raising('Network connection lost'), db => db.batch([db.prepare('SELECT 1'), db.prepare('SELECT 2')]));
    expect(parsed()[0]).toMatchObject({ mode: 'batch', statements: 2 });
  });

  it('writes nothing for a diagnosed refusal or a shared denial', async () => {
    await read(raising('D1_ERROR: review_claude_usage_denied: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)'));
    await read(raising('D1_ERROR: app_youtube_feature_shared_denied: SQLITE_CONSTRAINT'));
    expect(lines).toEqual([]);
  });

  it('writes nothing for an answered read', async () => {
    const client = createRemoteD1({ url, namespace, secret, fetch: async (target, init) => handleRemoteD1Request(new Request(target, init), environment(answering(() => ({ success: true, meta, results: [] })))) });
    await client.prepare('SELECT 1').all();
    expect(lines).toEqual([]);
  });

  it('caps the line at 60 a minute and reports the excess on the next line written', async () => {
    const binding = raising('Network connection lost');
    for (let i = 0; i < 63; i++) await read(binding);
    expect(lines).toHaveLength(60);
    expect(parsed().some(line => 'suppressed' in line)).toBe(false);
    vi.setSystemTime(Date.now() + 60_000);
    await read(binding);
    expect(lines).toHaveLength(61);
    expect(parsed()[60]).toMatchObject({ kind: 'unreachable', suppressed: 3 });
    await read(binding);
    expect(parsed()[61]).not.toHaveProperty('suppressed');
  });
});
