import { expect, it, vi } from 'vitest';
import { createIndependentDispatch, createMaintenanceDispatch } from './independent-dispatch';
it('links while a model is stalled, without overlapping or queuing maintenance', async () => {
  let now = 0;
  let finish!: () => void;
  const model = createIndependentDispatch(0, () => now);
  const mentions = createIndependentDispatch(30_000, () => now);
  const slow = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  const link = vi.fn(async () => {});
  const failed = vi.fn();
  model(slow, failed);
  mentions(link, failed);
  await new Promise(resolve => setTimeout(resolve, 0));
  now = 30_000;
  model(slow, failed);
  mentions(link, failed);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(slow).toHaveBeenCalledTimes(1);
  expect(link).toHaveBeenCalledTimes(2);
  finish();
  expect(failed).not.toHaveBeenCalled();
});

it('single-flight-only maintenance leaves delayed starts to the inner cadence owner', async () => {
  let now = 0;
  let last: number | undefined;
  const starts: number[] = [];
  const dispatch = createMaintenanceDispatch(() => now);
  const work = async () => {
    if (last !== undefined && now - last < 180_000) return;
    last = now;
    starts.push(now);
  };
  const failed = vi.fn();
  dispatch(work, failed);
  now = 2;
  await new Promise(resolve => setTimeout(resolve, 0));
  now = 180_000;
  dispatch(work, failed);
  await new Promise(resolve => setTimeout(resolve, 0));
  now = 185_000; // next ordinary poll tick, not another three-minute wait
  dispatch(work, failed);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(starts).toEqual([2, 185_000]);
});
