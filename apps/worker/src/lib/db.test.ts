import {afterEach, beforeEach, expect, test, vi} from 'vitest';

const mocks = vi.hoisted(() => ({createDb:vi.fn(), execute:vi.fn(), transaction:vi.fn(), end:vi.fn()}));
vi.mock('@tsukimi/db', async original => ({...await original<object>(), createDb:mocks.createDb}));
vi.mock('./log', () => ({log:{info:vi.fn(), warn:vi.fn(), error:vi.fn()}}));

let database: typeof import('./db');
const originalArgv = [...process.argv];
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-20T00:00:00Z'));
  vi.stubEnv('DATABASE_URL', 'postgres://test-only@127.0.0.1/unused');
  process.argv[2] = 'serve';
  mocks.execute.mockResolvedValue([{statement_timeout:'2min'}]);
  mocks.transaction.mockImplementation(async work => work({
    execute:vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([{compatible:true}]),
  }));
  mocks.end.mockResolvedValue(undefined);
  mocks.createDb.mockImplementation(() => ({execute:mocks.execute, transaction:mocks.transaction, $client:{end:mocks.end}}));
  database = await import('./db');
});

afterEach(async () => {
  await database.closeDb();
  process.argv.splice(0, process.argv.length, ...originalArgv);
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

test('real singleton initialization recovers an unknown boot result during later ordinary work', async () => {
  mocks.transaction.mockRejectedValueOnce(new Error('CONNECT_TIMEOUT'));
  const client = database.db();
  await settle();
  expect(database.workerDatabaseStatus().schemaCompatible).toBeNull();
  await client.execute({} as never); // ordinary database work has recovered
  for (let i=0;i<100;i++) {
    expect(database.db()).toBe(client);
    database.workerDatabaseStatus();
  }
  expect(mocks.transaction).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(mocks.transaction).toHaveBeenCalledTimes(1); // no autonomous retry loop
  database.db();
  await settle();
  expect(database.workerDatabaseStatus().schemaCompatible).toBe(true);
  await vi.advanceTimersByTimeAsync(86_400_000);
  database.db();
  expect(mocks.transaction).toHaveBeenCalledTimes(2);
  expect(mocks.createDb).toHaveBeenCalledOnce();
});

test('a successfully queried schema mismatch stays incompatible and does not retry', async () => {
  mocks.transaction.mockImplementationOnce(async work => work({
    execute:vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([{compatible:false}]),
  }));
  database.db();
  await settle();
  expect(database.workerDatabaseStatus().schemaCompatible).toBe(false);
  await vi.advanceTimersByTimeAsync(86_400_000);
  database.db();
  expect(mocks.transaction).toHaveBeenCalledOnce();
});

test('overlapping callers share one pending probe and stale completion cannot mark a reopened pool ready', async () => {
  let complete!: (value:boolean) => void;
  mocks.transaction.mockImplementationOnce(() => new Promise(resolve => {complete=resolve;}));
  database.db();
  for (let i=0;i<100;i++) database.db();
  expect(mocks.transaction).toHaveBeenCalledOnce();
  await database.closeDb();
  mocks.transaction.mockRejectedValueOnce(new Error('temporary failure'));
  database.db();
  await settle();
  complete(true);
  await settle();
  expect(database.workerDatabaseStatus().schemaCompatible).toBeNull();
  await vi.advanceTimersByTimeAsync(30_000);
  database.db();
  await settle();
  expect(database.workerDatabaseStatus().schemaCompatible).toBe(true);
});

test('persistent failure backs off to hourly probes with a bounded daily query count', async () => {
  mocks.transaction.mockRejectedValue(new Error('offline'));
  database.db();
  await settle();
  for (let second=30;second<=86_400;second+=30) {
    await vi.advanceTimersByTimeAsync(30_000);
    database.db();
    await settle();
  }
  expect(mocks.transaction.mock.calls.length).toBeLessThanOrEqual(32);
  expect(mocks.transaction.mock.calls.length).toBeGreaterThan(24);
  expect(database.workerDatabaseStatus().schemaCompatible).toBeNull();
  const count=mocks.transaction.mock.calls.length;
  for (let i=0;i<100;i++) database.workerDatabaseStatus();
  expect(mocks.transaction).toHaveBeenCalledTimes(count);
});

test('deadline expiry retains single flight until the original transaction settles', async () => {
  let finish!: (value:boolean) => void;
  mocks.transaction.mockImplementationOnce(() => new Promise(resolve => {finish=resolve;}));
  database.db();
  await vi.advanceTimersByTimeAsync(60_000);
  database.db();
  expect(database.workerDatabaseStatus().schemaCompatible).toBeNull();
  expect(mocks.transaction).toHaveBeenCalledOnce();
  finish(true); // Late success must not become a healthy verdict after timeout.
  await settle();
  expect(database.workerDatabaseStatus().schemaCompatible).toBeNull();
  database.db();
  await settle();
  expect(database.workerDatabaseStatus().schemaCompatible).toBe(true);
  expect(mocks.transaction).toHaveBeenCalledTimes(2);
});

test('one-shot commands never start readiness probes', async () => {
  process.argv[2]='prune-viewer-snapshots';
  database.db();
  await settle();
  await vi.advanceTimersByTimeAsync(86_400_000);
  database.db();
  expect(mocks.transaction).not.toHaveBeenCalled();
  expect(mocks.execute).not.toHaveBeenCalled();
});
