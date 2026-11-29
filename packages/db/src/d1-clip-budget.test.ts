import { afterEach, expect, it, vi } from 'vitest';
import { CLIP_D1_BUDGET_MS, reserveClipRssFallback, selectClipPushWork, settleClipPushEvents } from './d1/clip-worker';
import { repairClipOrphans, restoreNamedClip } from './d1/clip-maintenance';

// The clip push drain read its inbox and settled it under the 1 s YouTube admission bound. From Render that round
// trip's p99 is about 1.3 s (/monitor d1Transport, 'clip push drain'), so about one drain in twenty threw
// D1DeadlineError and was skipped, sometimes after the rows had already arrived (Oct 16 and 19). Both calls are
// safe to repeat: the read only nudges shared channels, and settlement updates only unprocessed rows. They get the
// clip store budget; the recovery reservation spends YouTube allowance and keeps its 1 s commit bound. Each budget
// is pinned exactly: still pending 1 ms before it, a deadline at it.
afterEach(() => { vi.useRealTimers(); });
const id = '00000000-0000-4000-8000-000000000001';
function slowBinding(ms: number) {
  const slow = () => new Promise(resolve => setTimeout(() => resolve('not a receipt'), ms));
  const statement = (): any => ({ bind: () => statement(), all: slow, run: slow, raw: slow, first: slow });
  return { prepare: () => statement(), batch: vi.fn(slow) };
}
const failure = async (work: Promise<unknown>) => { try { await work; return null; } catch (error) { return error as Error; } };

/** A call on a binding that never answers: still pending at budget - 1 ms, a D1DeadlineError at the budget. */
async function budget(ms: number, call: (binding: never) => Promise<unknown>) {
  vi.useFakeTimers();
  let settled = false;
  const outcome = failure(call(slowBinding(10 * 60_000) as never)).finally(() => { settled = true; });
  await vi.advanceTimersByTimeAsync(ms - 1);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect((await outcome)?.name).toBe('D1DeadlineError');
}

it('the clip store budget is 5 s', () => {
  expect(CLIP_D1_BUDGET_MS).toBe(5000);
});

it('the push inbox read and its settlement get the clip store budget', async () => {
  await budget(5000, b => selectClipPushWork(b, 200));
  await budget(5000, b => settleClipPushEvents(b, [id]));
  // An answer slower than 1 s but inside the budget is judged on its content (here a fake receipt, rejected).
  vi.useFakeTimers();
  const slow = failure(selectClipPushWork(slowBinding(1500) as never, 200));
  await vi.advanceTimersByTimeAsync(1500);
  expect((await slow)?.message).toBe('Unknown clip inbox result');
});

// Round 1 of the #1540 review: the daily poll-clips repairs are repeat-safe too (ON CONFLICT DO NOTHING, guarded
// UPDATEs), and a timeout there fails that day's slot.
it('the orphan repair and named-clip restoration get the clip store budget', async () => {
  await budget(5000, b => repairClipOrphans(b, 500));
  await budget(5000, b => restoreNamedClip(b, { id, title: 't', talents: [id] }));
});

it('the RSS fallback reservation keeps its 1 s commit budget', async () => {
  await budget(1000, b => reserveClipRssFallback(b, { source: 'push', units: 1, dailyLimit: 60000 }));
});
