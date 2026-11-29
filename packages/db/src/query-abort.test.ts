import { expect, it } from 'vitest';

import { currentQueryAbortSignal, withQueryAbort } from './query-abort';

it('exposes the signal inside the chain, across awaits, and nowhere else', async () => {
  const controller = new AbortController();
  expect(currentQueryAbortSignal()).toBeUndefined();
  await withQueryAbort(controller.signal, async () => {
    expect(currentQueryAbortSignal()).toBe(controller.signal);
    await Promise.resolve();
    expect(currentQueryAbortSignal()).toBe(controller.signal);
  });
  expect(currentQueryAbortSignal()).toBeUndefined();
});

it('keeps concurrent chains separate', async () => {
  const a = new AbortController();
  const b = new AbortController();
  const seen: AbortSignal[] = [];
  await Promise.all([
    withQueryAbort(a.signal, async () => {
      await Promise.resolve();
      seen.push(currentQueryAbortSignal()!);
    }),
    withQueryAbort(b.signal, async () => {
      seen.push(currentQueryAbortSignal()!);
    }),
  ]);
  expect(seen).toEqual([b.signal, a.signal]);
});
