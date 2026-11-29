import { afterEach, expect, it, vi } from 'vitest';
import { createD1DiscoveryReaders } from './d1/discovery';
import { reserveReverseLookup, reserveYouTubeComments } from './d1/youtube-features';
import { createD1CorrectionAdmissionStore } from './d1/correction-admission';

// The instant reviewer's find_collaborators is admitted (a zero-unit snapshot preflight), reserves one cache-only
// lookup (a fenced D1 write) and runs one staged discovery batch, all through the corrections lane. With 3 s, 1 s
// and 3 s client budgets, a call slowed by the Render to D1 round trip (which misses 1 s often enough: #1492
// measured 13.4% of 1 s status claims) timed out as D1DeadlineError, an unknown outcome that latched every
// reviewer write for about 3.5 minutes (Oct 12, 14:09 and 17:05 UTC). Those calls get longer budgets; every other
// reader, reservation and admission keeps its own. Each budget is pinned exactly: still pending 1 ms before it,
// a deadline at it.
afterEach(() => { vi.useRealTimers(); });
const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
function slowBinding(ms: number) {
  const statement = (): any => ({ bind: () => statement() });
  return { prepare: () => statement(), batch: vi.fn(() => new Promise(resolve => setTimeout(() => resolve('not a receipt'), ms))) };
}
const failure = async (work: Promise<unknown>) => { try { await work; return null; } catch (error) { return error as Error & { cause?: Error }; } };
const deadline = (error: (Error & { cause?: Error }) | null) => error?.name === 'D1DeadlineError' || error?.cause?.name === 'D1DeadlineError';

/** A call on a binding that never answers: still pending at budget - 1 ms, a D1DeadlineError at the budget. */
async function budget(ms: number, call: (binding: never) => Promise<unknown>) {
  vi.useFakeTimers();
  let settled = false;
  const outcome = failure(call(slowBinding(10 * 60_000) as never)).finally(() => { settled = true; });
  await vi.advanceTimersByTimeAsync(ms - 1);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(deadline(await outcome)).toBe(true);
}

it('the staged discovery read and its party recheck (peer) get 10 s', async () => {
  await budget(10_000, b => createD1DiscoveryReaders(b).read(id(1), []));
  await budget(10_000, b => createD1DiscoveryReaders(b).peer(id(1), id(2), id(3)));
  // Within the budget the batch's own answer decides (here a fake receipt, rejected as invalid).
  vi.useFakeTimers();
  const slow = failure(createD1DiscoveryReaders(slowBinding(9900) as never).read(id(1), []));
  await vi.advanceTimersByTimeAsync(9900);
  expect((await slow)?.cause?.message).toBe('Invalid discovery receipt');
});

it('the identities read keeps its 3 s budget', async () => {
  await budget(3000, b => createD1DiscoveryReaders(b).identities(['UC' + 'x'.repeat(22)], id(1)));
});

it('the cache-only lookup reservation gets 5 s', async () => {
  await budget(5000, b => reserveReverseLookup(b));
});

it('a reservation that admits a YouTube request keeps its 1 s commit budget', async () => {
  await budget(1000, b => reserveYouTubeComments(b, 'abcdefghijk', 'key123', 100));
});

// Round 2 of the #1499 review: find_collaborators is admitted first, as a zero-unit review_snapshot preflight.
it('the zero-unit admission preflight gets 10 s; an admission that spends units keeps 3 s', async () => {
  for (const tool of ['review_snapshot', 'review_capabilities']) await budget(10_000, b => createD1CorrectionAdmissionStore(b).admit(tool, 0));
  await budget(3000, b => createD1CorrectionAdmissionStore(b).admit('review_collaborator', 1));
});
