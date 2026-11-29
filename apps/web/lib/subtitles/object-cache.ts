import { descriptor, readSubtitleObject, validateBody } from '@tsukimi/db/subtitle-objects';

/** The R2 operations this cache uses (a subset of R2Bucket). */
export interface SubtitleObjectBucket {
  get(key: string): Promise<{ size: number; arrayBuffer(): Promise<ArrayBuffer>; body?: { cancel(): Promise<void> } } | null>;
  put(key: string, value: Uint8Array, options?: unknown): Promise<unknown>;
}
type Cue = unknown;
type Metadata = Parameters<typeof descriptor>[0];
type OriginRead = (metadata: ReturnType<typeof descriptor>) => Promise<{ body: Uint8Array; cues: Cue[] }>;

/** One budget for the optional R2 read, lookup and body together. R2 get has
 * no abort signal, so an expired read is abandoned (a late body is released),
 * not cancelled; the origin read then runs with its own 5s timeout. */
export const R2_READ_BUDGET_MS = 1_000;

async function readCopy(bucket: SubtitleObjectBucket, d: ReturnType<typeof descriptor>): Promise<Buffer | null> {
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>(resolve => { timer = setTimeout(() => { expired = true; resolve(null); }, R2_READ_BUDGET_MS); });
  const attempt = (async () => {
    const copy = await bucket.get(d.payloadKey);
    if (!copy) return null;
    if (expired || copy.size !== d.payloadBytes) { void copy.body?.cancel().catch(() => {}); return null; }
    return Buffer.from(await copy.arrayBuffer());
  })();
  attempt.catch(() => { /* A failure after the deadline has nobody waiting for it. */ });
  try { return await Promise.race([attempt, deadline]); } finally { clearTimeout(timer); }
}

/**
 * Read-through R2 copy of a private subtitle object. Objects are content-
 * addressed (`v1/<sha256>.json`) and immutable, so a copy never goes stale.
 * Supabase Storage stays the writer and source of truth; R2 only keeps viewer
 * reads off its egress quota. Every copy is verified (size, SHA-256, cue count)
 * before it is served, and an R2 failure, a slow read or a bad copy falls back
 * to the origin. The copy is optional: filling it never delays or fails the
 * response (without `waitUntil` the write is not awaited).
 */
export async function readSubtitleObjectCached(metadata: Metadata, bucket: SubtitleObjectBucket | undefined,
  read: OriginRead = readSubtitleObject as OriginRead, waitUntil?: (promise: Promise<unknown>) => void,
): Promise<{ cues: Cue[]; store: 'r2' | 'origin' }> {
  const d = descriptor(metadata);
  if (bucket) {
    try {
      const body = await readCopy(bucket, d);
      if (body) return { cues: validateBody(body, d), store: 'r2' };
    } catch { /* R2 unavailable or a bad copy: the origin decides. */ }
  }
  const origin = await read(d);
  if (bucket) {
    try {
      const write = Promise.resolve(bucket.put(d.payloadKey, origin.body, {
        httpMetadata: { contentType: 'application/json' },
        customMetadata: { sha256: d.payloadSha256 },
      })).catch(() => { /* A failed copy only means the next read goes to the origin. */ });
      waitUntil?.(write);
    } catch { /* Same: the copy is optional. */ }
  }
  return { cues: origin.cues, store: 'origin' };
}
