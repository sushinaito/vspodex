import { afterEach, expect, it, vi } from 'vitest';
import { createD1ClipJobsStore } from './d1-jobs';

// Every clip store read and write ran under the 1 s YouTube admission bound. From Render the clip push drain's and
// sweep's D1 round trips have a p99 of about 1.2-1.3 s (/monitor d1Transport), so the drain lost about one run in
// twenty to D1DeadlineError and a channel's ingest failed after its feed read a few times an hour. A timed-out
// call is retried on the next pass, which re-reads what it needs (`existing`, the unprocessed inbox), so these get
// the clip store budget. The RSS fallback reservation spends YouTube allowance and keeps 1 s. Each budget is
// pinned exactly: still pending 1 ms before it, a deadline at it.
afterEach(() => { vi.useRealTimers(); });
const id = '00000000-0000-4000-8000-000000000001';
const video = 'abcdefghijk';
function slowBinding(ms: number) {
  const slow = () => new Promise(resolve => setTimeout(() => resolve('not a receipt'), ms));
  const statement = (): any => ({ bind: () => statement(), all: slow, run: slow, raw: slow, first: slow });
  return { prepare: () => statement(), batch: vi.fn(slow) };
}
const failure = async (work: Promise<unknown>) => { try { await work; return null; } catch (error) { return error as Error; } };
type Store = ReturnType<typeof createD1ClipJobsStore>;

/** A call on a binding that never answers: still pending at budget - 1 ms, a D1DeadlineError at the budget. */
async function budget(ms: number, call: (store: Store) => Promise<unknown>) {
  vi.useFakeTimers();
  let settled = false;
  const outcome = failure(call(createD1ClipJobsStore(slowBinding(10 * 60_000) as never))).finally(() => { settled = true; });
  await vi.advanceTimersByTimeAsync(ms - 1);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect((await outcome)?.name).toBe('D1DeadlineError');
}

it('ingest reads and writes get 5 s', async () => {
  await budget(5000, s => s.existing(id, [video]));
  await budget(5000, s => s.updateVideo(id, video, { title: 't' } as never));
  await budget(5000, s => s.insertVideoWithTalents({ clipChannelId: id, platformVideoId: video, title: 't' } as never, []));
  await budget(5000, s => s.updateChannel(id, { displayName: 'n' } as never));
  await budget(5000, s => s.findSource('youtube', video));
  await budget(5000, s => s.youtubeLinks());
});

it('sweep and push-drain reads and writes get 5 s', async () => {
  await budget(5000, s => s.selectChannels('rss', 10));
  await budget(5000, s => s.stampRss(id, new Date()));
  await budget(5000, s => s.stampRssMany([id], new Date()));
  await budget(5000, s => s.demoteUnlicensed(id));
  await budget(5000, s => s.selectPush(200));
  await budget(5000, s => s.settlePush([id]));
});

it('an answer slower than 1 s but inside the budget is judged on its content', async () => {
  vi.useFakeTimers();
  const slow = failure(createD1ClipJobsStore(slowBinding(1500) as never).stampRssMany([id], new Date()));
  await vi.advanceTimersByTimeAsync(1500);
  expect((await slow)?.message).toBe('Unknown clip stamp acknowledgement');
});

it('the RSS fallback reservation keeps its 1 s commit budget', async () => {
  await budget(1000, s => s.recovery!.reserve('push', 1));
});
