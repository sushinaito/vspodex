import { it, expect, vi } from 'vitest';
import { createExternalLiveCache, createExternalLiveDispatcher } from './cache';
it('coalesces concurrent readers and reuses completed results for 30 seconds', async () => {
  let now = 0;
  const load = vi.fn(async () => 42);
  const read = createExternalLiveCache(load, () => now);
  expect(
    await Promise.all(Array.from({ length: 20 }, () => read('same'))),
  ).toEqual(Array(20).fill(42));
  now = 29_999;
  await read('same');
  expect(load).toHaveBeenCalledTimes(1);
  now = 30_000;
  await read('same');
  expect(load).toHaveBeenCalledTimes(2);
});
it('bounds many-identity reads and replenishes one fill per 30 seconds', async () => {
  let now = 0;
  const load = vi.fn(async () => 42);
  const read = createExternalLiveCache(load, () => now);
  for (let i = 0; i < 16; i++) await read(String(i));
  await expect(read('overflow')).rejects.toThrow('budget');
  expect(load).toHaveBeenCalledTimes(16);
  now = 30_000;
  await read('overflow');
  expect(load).toHaveBeenCalledTimes(17);
});
it('caches failures and never refills on a backwards clock', async () => {
  let now = 100;
  const load = vi.fn(async () => {
    throw new Error('database');
  });
  const read = createExternalLiveCache(load, () => now);
  await expect(read('same')).rejects.toThrow('database');
  now = 0;
  await expect(read('same')).rejects.toThrow('database');
  expect(load).toHaveBeenCalledTimes(1);
});

it('shares only in-flight admission work and keeps it inside the same read budget', async () => {
  let now=0;
  const load=vi.fn(async()=>42);
  const dispatch=createExternalLiveCache(load,()=>now,key=>key.startsWith('read:'));
  await Promise.all(Array.from({length:20},()=>dispatch('interest:same')));
  expect(load).toHaveBeenCalledTimes(1);
  await dispatch('interest:same');
  expect(load).toHaveBeenCalledTimes(2);
  now=-100;
  await dispatch('interest:same');
  expect(load).toHaveBeenCalledTimes(3);
  for(let i=0;i<13;i++) await dispatch('read:'+i);
  await expect(dispatch('interest:same')).rejects.toThrow('budget');
  now=30_000;
  await dispatch('interest:same');
  expect(load).toHaveBeenCalledTimes(17);
});
it('does not reuse a failed admission after its request finishes',async()=>{
  const load=vi.fn().mockRejectedValueOnce(new Error('db')).mockResolvedValue(42);
  const dispatch=createExternalLiveCache(load,Date.now,()=>false);
  await expect(dispatch('interest')).rejects.toThrow('db');
  await expect(dispatch('interest')).resolves.toBe(42);
});

it('charges both admission queries before starting work without increasing the shared ceiling',async()=>{
  let now=0;
  const load=vi.fn(async()=>42);
  const dispatch=createExternalLiveCache(load,()=>now,()=>false,key=>key==='interest'?2:1);
  for(let i=0;i<7;i++) await dispatch('interest');
  await dispatch('read');
  await expect(dispatch('interest')).rejects.toThrow('budget');
  expect(load).toHaveBeenCalledTimes(8);
  now=30_000;
  await dispatch('interest');
  expect(load).toHaveBeenCalledTimes(9);
});

it('keeps admission capacity under sustained competing snapshot traffic without increasing the query ceiling', async () => {
  let now = 0;
  let queries = 0;
  const admissions: number[] = [];
  const dispatch = createExternalLiveDispatcher(async key => {
    queries += key.startsWith('interest:') ? 2 : 1;
    if (key.startsWith('interest:')) admissions.push(now);
    return 42;
  }, () => now);
  for (let i = 0; i < 16; i++) await dispatch(`read:burst-${i}`).catch(() => undefined);
  // Spend any reserved balance, then require it to accumulate again under load.
  await dispatch('interest:initial').catch(() => undefined);
  admissions.length = 0;
  for (now = 15_000; now <= 60 * 60_000; now += 15_000) {
    await dispatch(`read:${now % 30_000 === 0 ? 'target' : 'competitor'}`).catch(() => undefined);
    if (now % 60_000 === 0) await dispatch('interest:target').catch(() => undefined);
    expect(queries).toBeLessThanOrEqual(16 + Math.floor(now / 30_000));
  }
  expect(admissions.length).toBeGreaterThan(0);
  expect(admissions[0]).toBeLessThanOrEqual(60_000);
});

it('reserves enough for a cup-start admission (three statements) while reads are refused', async () => {
  let now = 0;
  const load = vi.fn(async () => 42);
  const dispatch = createExternalLiveDispatcher(load, () => now);
  // Reads stop once only the reserve is left; the dearest admission still fits.
  let reads = 0;
  for (; reads < 16; reads++) {
    try { await dispatch(`read:${reads}`); } catch { break; }
  }
  expect(reads).toBe(13);
  await expect(dispatch('read:more')).rejects.toThrow('budget');
  await expect(dispatch('cup-start:a:youtube')).resolves.toBe(42);
  await expect(dispatch('interest:b:youtube')).rejects.toThrow('budget');
  now = 60_000;
  await expect(dispatch('interest:b:youtube')).resolves.toBe(42);
  expect(load).toHaveBeenCalledTimes(15);
});

it('prices a native-scoped ordinary admission at two tokens and a cup-start hint at three, with or without a storage suffix', async () => {
  let now = 0;
  const load = vi.fn(async () => 42);
  const dispatch = createExternalLiveDispatcher(load, () => now);
  // 16 tokens: eight ordinary native admissions fit, a ninth does not.
  for (let i = 0; i < 8; i++) await dispatch(`interest:id-${i}:youtube:native-web-d1:spec`);
  await expect(dispatch('interest:id-8:youtube:native-web-d1:spec')).rejects.toThrow('budget');
  now = 90_000;
  // Three tokens back: one cup-start hint (three statements), scoped or not.
  await expect(dispatch('cup-start:id-9:youtube:native-web-d1:spec')).resolves.toBe(42);
  await expect(dispatch('cup-start:id-10:youtube')).rejects.toThrow('budget');
  now = 180_000;
  await expect(dispatch('cup-start:id-10:youtube')).resolves.toBe(42);
  expect(load).toHaveBeenCalledTimes(10);
});

it.each([
  ['read:next:youtube', 120],
  ['interest:next:youtube', 60],
  ['cup-start:next:youtube', 90],
] as const)('reports when %s can fit without spending tokens or loading on a refusal', async (key, seconds) => {
  let now = 0;
  const load = vi.fn(async () => 42);
  const dispatch = createExternalLiveDispatcher(load, () => now);
  for (let i = 0; i < 8; i++) await dispatch(`interest:${i}:youtube`);

  await expect(dispatch(key)).rejects.toMatchObject({
    name: 'ExternalLiveThrottled', retryAfterSeconds: seconds,
  });
  now = 15_001;
  await expect(dispatch(key)).rejects.toMatchObject({
    name: 'ExternalLiveThrottled', retryAfterSeconds: seconds - 15,
  });
  now = seconds * 1000 - 1;
  await expect(dispatch(key)).rejects.toMatchObject({
    name: 'ExternalLiveThrottled', retryAfterSeconds: 1,
  });
  expect(load).toHaveBeenCalledTimes(8);
  now += 1;
  await expect(dispatch(key)).resolves.toBe(42);
  expect(load).toHaveBeenCalledTimes(9);
});

it('does not turn a failed storage load into a throttle', async () => {
  const error = new Error('storage failed');
  const dispatch = createExternalLiveDispatcher(async () => { throw error; });
  await expect(dispatch('read:identity:youtube')).rejects.toBe(error);
});

// Production, 2026-10-03 21:15 JST: during the CR Cup scrim the shared bucket
// (one refill per 30 s per process) answered most CR Cup POV snapshot reads
// with 429. Reads of a fixed, known identity set bypass the bucket and the
// entry ceiling; they are still coalesced and cached for 30 seconds, so each
// costs at most one query per 30 s per process.
it('lets exempt reads through an empty bucket, still cached for 30 seconds, while other work stays throttled', async () => {
  let now = 0;
  const load = vi.fn(async () => 42);
  const dispatch = createExternalLiveDispatcher(load, () => now, key => key.startsWith('read:pov-'));
  for (let i = 0; i < 8; i++) await dispatch(`interest:${i}:youtube`);
  await expect(dispatch('read:other:youtube')).rejects.toMatchObject({ name: 'ExternalLiveThrottled' });
  await expect(dispatch('interest:x:youtube')).rejects.toMatchObject({ name: 'ExternalLiveThrottled' });
  for (let i = 0; i < 80; i++) await expect(dispatch(`read:pov-${i}:youtube`)).resolves.toBe(42);
  expect(load).toHaveBeenCalledTimes(88);
  await dispatch('read:pov-0:youtube');
  expect(load).toHaveBeenCalledTimes(88);
  now = 30_000;
  await dispatch('read:pov-0:youtube');
  expect(load).toHaveBeenCalledTimes(89);
  // Eighty live (cached) exempt reads do not fill the entry ceiling for other work.
  const fresh = createExternalLiveDispatcher(load, () => now, key => key.startsWith('read:pov-'));
  for (let i = 0; i < 80; i++) await fresh(`read:pov-${i}:youtube`);
  await expect(fresh('interest:after:youtube')).resolves.toBe(42);
  await expect(fresh('read:other:youtube')).resolves.toBe(42);
  // Only reads are ever exempt.
  const admissions = createExternalLiveDispatcher(load, () => now, () => true);
  for (let i = 0; i < 8; i++) await admissions(`interest:${i}:youtube`);
  await expect(admissions('interest:9:youtube')).rejects.toMatchObject({ name: 'ExternalLiveThrottled' });
});
