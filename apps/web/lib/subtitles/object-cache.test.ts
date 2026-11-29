import { createHash } from 'node:crypto';
import { readSubtitleObject } from '@tsukimi/db/subtitle-objects';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { R2_READ_BUDGET_MS, readSubtitleObjectCached, type SubtitleObjectBucket } from './object-cache';

// Subtitle objects are content-addressed (v1/<sha256>.json) and immutable, so
// an R2 copy can serve them indefinitely; Supabase Storage stays the writer and
// the source of truth (2026-10-08: keep Supabase egress near zero after D1).
const cues = [{ s: 0, e: 1000, ja: '原文', zh: '字幕' }];
const body = Buffer.from(JSON.stringify(cues));
const sha = createHash('sha256').update(body).digest('hex');
const meta = { payloadKey: `v1/${sha}.json`, payloadSha256: sha, payloadBytes: body.byteLength, cueCount: 1 };
const copyOf = (stored: Uint8Array) => stored.buffer.slice(stored.byteOffset, stored.byteOffset + stored.byteLength) as ArrayBuffer;

function bucket(stored?: Uint8Array, opts: { getThrows?: boolean; putThrows?: boolean } = {}) {
  const puts: Array<{ key: string; value: Buffer }> = [];
  const b: SubtitleObjectBucket = {
    get: vi.fn(async (key: string) => {
      if (opts.getThrows) throw new Error('r2 down');
      if (key !== meta.payloadKey || !stored) return null;
      return { size: stored.byteLength, arrayBuffer: async () => copyOf(stored) };
    }),
    put: vi.fn(async (key: string, value: Uint8Array) => {
      if (opts.putThrows) throw new Error('r2 write failed');
      puts.push({ key, value: Buffer.from(value) });
    }),
  };
  return { b, puts };
}
const origin = () => vi.fn(async () => ({ body, cues }));
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
afterEach(() => { vi.useRealTimers(); });

describe('read-through R2 cache for subtitle objects', () => {
  it('serves a verified R2 copy without touching Supabase Storage', async () => {
    const { b } = bucket(new Uint8Array(body)); const read = origin();
    expect(await readSubtitleObjectCached(meta, b, read)).toMatchObject({ cues, store: 'r2' });
    expect(read).not.toHaveBeenCalled();
    expect(b.put).not.toHaveBeenCalled();
  });

  it('on a miss reads the origin once and stores the verified bytes under the same key', async () => {
    const { b, puts } = bucket(); const read = origin(); const waitUntil = vi.fn();
    expect(await readSubtitleObjectCached(meta, b, read, waitUntil)).toMatchObject({ cues, store: 'origin' });
    await waitUntil.mock.calls[0]![0];
    expect(read).toHaveBeenCalledTimes(1);
    expect(puts).toEqual([{ key: meta.payloadKey, value: body }]);
  });

  it('copies the exact origin bytes (noncanonical JSON) through the real Storage reader', async () => {
    const raw = Buffer.from('[ {"zh":"字幕", "e":1000,"s":0,\n "ja":"原文"} ]\n');
    const rawSha = createHash('sha256').update(raw).digest('hex');
    const rawMeta = { payloadKey: `v1/${rawSha}.json`, payloadSha256: rawSha, payloadBytes: raw.byteLength, cueCount: 1 };
    const fetcher = vi.fn(async () => new Response(new Uint8Array(raw), { status: 200 }));
    const config = { origin: 'https://abcdefghijklmnopqrst.supabase.co', key: 'sb_secret_' + 'x'.repeat(40) };
    const realRead = (d: typeof rawMeta) => readSubtitleObject(d, config, fetcher as unknown as typeof fetch);
    const puts: Uint8Array[] = []; const waitUntil = vi.fn();
    const b: SubtitleObjectBucket = { get: vi.fn(async () => null), put: vi.fn(async (_k: string, v: Uint8Array) => { puts.push(Buffer.from(v)); }) };
    expect(await readSubtitleObjectCached(rawMeta, b, realRead as never, waitUntil)).toMatchObject({ store: 'origin' });
    await waitUntil.mock.calls[0]![0];
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(puts).toHaveLength(1);
    expect(Buffer.compare(Buffer.from(puts[0]!), raw)).toBe(0);
    expect(createHash('sha256').update(puts[0]!).digest('hex')).toBe(rawSha);
  });

  it('never serves a corrupt R2 copy: falls back to the origin and overwrites it', async () => {
    const tampered = Buffer.from(JSON.stringify([{ s: 0, e: 1000, ja: '偽', zh: '假字' }]));
    const sameSize = new Uint8Array(body.byteLength); sameSize.set(tampered.subarray(0, body.byteLength));
    const { b, puts } = bucket(sameSize); const read = origin(); const waitUntil = vi.fn();
    expect(await readSubtitleObjectCached(meta, b, read, waitUntil)).toMatchObject({ cues, store: 'origin' });
    await waitUntil.mock.calls[0]![0];
    expect(read).toHaveBeenCalledTimes(1);
    expect(puts).toEqual([{ key: meta.payloadKey, value: body }]);
  });

  it('treats a size mismatch as a miss without reading the R2 body', async () => {
    const arrayBuffer = vi.fn(async () => { throw new Error('body must not be read'); });
    const b: SubtitleObjectBucket = { get: vi.fn(async () => ({ size: body.byteLength + 7, arrayBuffer })), put: vi.fn(async () => undefined) };
    const read = origin();
    expect(await readSubtitleObjectCached(meta, b, read, vi.fn())).toMatchObject({ cues, store: 'origin' });
    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('R2 read or write failures never fail the request', async () => {
    for (const opts of [{ getThrows: true }, { putThrows: true }]) {
      const { b } = bucket(undefined, opts); const read = origin(); const waitUntil = vi.fn();
      expect(await readSubtitleObjectCached(meta, b, read, waitUntil)).toMatchObject({ cues, store: 'origin' });
      await waitUntil.mock.calls[0]![0];
    }
  });

  it('a put that throws synchronously, or a throwing scheduler, never fails the request', async () => {
    const b: SubtitleObjectBucket = { get: vi.fn(async () => null), put: vi.fn(() => { throw new Error('sync put failure'); }) };
    expect(await readSubtitleObjectCached(meta, b, origin(), vi.fn())).toMatchObject({ cues, store: 'origin' });
    const { b: ok } = bucket();
    expect(await readSubtitleObjectCached(meta, ok, origin(), () => { throw new Error('scheduler down'); })).toMatchObject({ cues, store: 'origin' });
  });

  it('hands a pending R2 write to waitUntil and responds without waiting for it', async () => {
    const write = deferred<void>(); const waitUntil = vi.fn();
    const b: SubtitleObjectBucket = { get: vi.fn(async () => null), put: vi.fn(() => write.promise) };
    expect(await readSubtitleObjectCached(meta, b, origin(), waitUntil)).toMatchObject({ cues, store: 'origin' });
    expect(b.put).toHaveBeenCalledTimes(1);
    expect(waitUntil).toHaveBeenCalledTimes(1);
    write.resolve();
    await waitUntil.mock.calls[0]![0];
  });

  it('without waitUntil a pending R2 write still never delays the origin response', async () => {
    const write = deferred<void>();
    const b: SubtitleObjectBucket = { get: vi.fn(async () => null), put: vi.fn(() => write.promise) };
    expect(await readSubtitleObjectCached(meta, b, origin())).toMatchObject({ cues, store: 'origin' });
    write.resolve();
  });

  it('a stalled R2 lookup falls back to the origin within the read budget', async () => {
    vi.useFakeTimers();
    const lookup = deferred<{ size: number; arrayBuffer(): Promise<ArrayBuffer>; body?: { cancel(): Promise<void> } } | null>();
    const b: SubtitleObjectBucket = { get: vi.fn(() => lookup.promise), put: vi.fn(async () => undefined) };
    const read = origin();
    const result = readSubtitleObjectCached(meta, b, read, vi.fn());
    await vi.advanceTimersByTimeAsync(R2_READ_BUDGET_MS - 1);
    expect(read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toMatchObject({ cues, store: 'origin' });
    expect(read).toHaveBeenCalledTimes(1);
    // Late completion after the fallback: the abandoned body is released, never read.
    const arrayBuffer = vi.fn(async () => copyOf(new Uint8Array(body))); const cancel = vi.fn(async () => undefined);
    lookup.resolve({ size: body.byteLength, arrayBuffer, body: { cancel } });
    await vi.advanceTimersByTimeAsync(0);
    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a stalled R2 body read falls back to the origin within the same budget', async () => {
    vi.useFakeTimers();
    const content = deferred<ArrayBuffer>();
    const b: SubtitleObjectBucket = { get: vi.fn(async () => ({ size: body.byteLength, arrayBuffer: () => content.promise })), put: vi.fn(async () => undefined) };
    const read = origin();
    const result = readSubtitleObjectCached(meta, b, read, vi.fn());
    await vi.advanceTimersByTimeAsync(R2_READ_BUDGET_MS - 1);
    expect(read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toMatchObject({ cues, store: 'origin' });
    content.resolve(copyOf(new Uint8Array(body)));
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('a late R2 rejection after the fallback is absorbed', async () => {
    vi.useFakeTimers();
    const lookup = deferred<null>();
    const b: SubtitleObjectBucket = { get: vi.fn(() => lookup.promise), put: vi.fn(async () => undefined) };
    const result = readSubtitleObjectCached(meta, b, origin(), vi.fn());
    await vi.advanceTimersByTimeAsync(R2_READ_BUDGET_MS);
    expect(await result).toMatchObject({ store: 'origin' });
    lookup.reject(new Error('late r2 failure'));
    await vi.advanceTimersByTimeAsync(0);
  });

  it('a fast R2 hit clears its budget timer', async () => {
    vi.useFakeTimers();
    const { b } = bucket(new Uint8Array(body));
    expect(await readSubtitleObjectCached(meta, b, origin())).toMatchObject({ store: 'r2' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('without a bucket reads the origin only', async () => {
    const read = origin();
    expect(await readSubtitleObjectCached(meta, undefined, read)).toMatchObject({ cues, store: 'origin' });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('an origin failure on a miss still fails (the route keeps its 503/inline fallback)', async () => {
    const { b } = bucket(); const read = vi.fn(async () => { throw new Error('offline'); });
    await expect(readSubtitleObjectCached(meta, b, read)).rejects.toThrow();
    expect(b.put).not.toHaveBeenCalled();
  });
});
