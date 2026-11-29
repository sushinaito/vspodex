// The native D1 path (#1307; not selected until the website cutover) ports
// migration 0117: a cup-start hint for a roster POV goes to the native
// cup-start command with the same static hosts PostgreSQL receives, and
// PostgreSQL is never touched. Anything without hosts (another identity, any
// platform but YouTube) stays ordinary native interest, as on PostgreSQL. The
// scope is the real one (`withNativeWebStorage` with an inert binding); only
// the store behind it is a fake.
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { NativeStorageUnavailableError } from '@tsukimi/db';
import { NATIVE_SIMILARITY_THRESHOLD, NATIVE_TEXT_PROFILE_ID } from '@tsukimi/db/d1/native-identity';
import { withNativeWebStorage } from '@/lib/db/native-web-context';
import { cupStartHosts } from '@/lib/campaigns/cup-start';
import { requestExternalLiveInterest } from './queries';

const fake = vi.hoisted(() => ({ interest: vi.fn(), cupStartInterest: vi.fn(), snapshot: vi.fn(), getDb: vi.fn() }));
// The dispatcher captures Date.now when the module loads; a skewed clock
// refills its process token bucket between tests (as the D1 parity suite does).
const clock = vi.hoisted(() => {
  const real = Date.now;
  let skew = 0;
  Date.now = () => real() + skew;
  return { real, refill: () => { skew += 17 * 30_000; } };
});
afterAll(() => { Date.now = clock.real; });
vi.mock('@tsukimi/db', async (original) => ({ ...(await original<object>()), getDb: fake.getDb }));
vi.mock('@/lib/db/native-web-context', async (original) => ({
  ...(await original<object>()),
  getNativeWebStore: () => ({ interest: fake.interest, cupStartInterest: fake.cupStartInterest, snapshot: fake.snapshot }),
}));

// でっぴー: an approved POV identity whose squad has no VSPO member, so every cup member is a host.
const id = '042d28ac-9bcc-4b23-a4ee-e0ad533109b9';
const unused = () => { throw new Error('the inert binding is never prepared'); };
const binding = { prepare: unused, batch: unused };
const native = <T>(run: () => Promise<T>) =>
  withNativeWebStorage({ binding, namespace: 'spec', textProfile: NATIVE_TEXT_PROFILE_ID, similarityThreshold: NATIVE_SIMILARITY_THRESHOLD }, run);

beforeEach(() => {
  clock.refill();
  vi.stubEnv('EXTERNAL_LIVE_PAGES_ENABLED', '1');
  fake.interest.mockReset().mockResolvedValue({ status: 'queued', retryAfterSeconds: 60 });
  fake.cupStartInterest.mockReset().mockResolvedValue({ status: 'queued', retryAfterSeconds: 1200, early: 'opened' });
  fake.getDb.mockReset().mockImplementation(() => { throw new Error('PostgreSQL must not be touched in a native request'); });
});

it('sends a cup-start hint for a roster POV to the native cup-start command with the static hosts, without PostgreSQL', async () => {
  const hosts = cupStartHosts(id)!;
  expect(hosts.slugs).toHaveLength(9);
  const result = await native(() => requestExternalLiveInterest(id, 'youtube', undefined, { kind: 'cup-start' }));
  expect(result).toEqual({ status: 'queued', retryAfterSeconds: 1200, early: 'opened' });
  expect(fake.cupStartInterest).toHaveBeenCalledTimes(1);
  expect(fake.cupStartInterest).toHaveBeenCalledWith(id, 'youtube', hosts);
  expect(fake.interest).not.toHaveBeenCalled();
  expect(fake.getDb).not.toHaveBeenCalled();
});

it('validates the native outcome like the PostgreSQL one', async () => {
  fake.cupStartInterest.mockResolvedValueOnce({ status: 'queued', retryAfterSeconds: 1200, early: 'promoted' });
  await expect(native(() => requestExternalLiveInterest(id, 'youtube', undefined, { kind: 'cup-start' }))).rejects.toThrow();
  fake.cupStartInterest.mockResolvedValueOnce(null);
  expect(await native(() => requestExternalLiveInterest(id, 'youtube', undefined, { kind: 'cup-start' }))).toBeNull();
});

it('keeps ordinary native interest for a hint without hosts: another identity or another platform', async () => {
  const other = '11111111-1111-4111-8111-111111111111';
  expect(cupStartHosts(other)).toBeNull();
  expect(await native(() => requestExternalLiveInterest(other, 'youtube', undefined, { kind: 'cup-start' }))).toEqual({ status: 'queued', retryAfterSeconds: 60 });
  expect(await native(() => requestExternalLiveInterest(id, 'twitch', undefined, { kind: 'cup-start' }))).toEqual({ status: 'queued', retryAfterSeconds: 60 });
  expect(await native(() => requestExternalLiveInterest(id, 'youtube'))).toEqual({ status: 'queued', retryAfterSeconds: 60 });
  expect(fake.interest.mock.calls).toEqual([[other, 'youtube'], [id, 'twitch'], [id, 'youtube']]);
  expect(fake.cupStartInterest).not.toHaveBeenCalled();
  expect(fake.getDb).not.toHaveBeenCalled();
});

it('still refuses an explicit PostgreSQL executor in a native request, hint or not', async () => {
  const executor = { execute: unused } as never;
  await expect(native(() => requestExternalLiveInterest(id, 'youtube', executor, { kind: 'cup-start' }))).rejects.toBeInstanceOf(NativeStorageUnavailableError);
  await expect(native(() => requestExternalLiveInterest(id, 'youtube', executor))).rejects.toBeInstanceOf(NativeStorageUnavailableError);
  expect(fake.interest).not.toHaveBeenCalled();
  expect(fake.cupStartInterest).not.toHaveBeenCalled();
});
