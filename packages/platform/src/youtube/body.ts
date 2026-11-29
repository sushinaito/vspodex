/** Bound both bytes and lifetime, including a stalled body after HTTP headers. */
export async function readYouTubeJson(response: Response, signal: AbortSignal, maxBytes = 4 * 1024 * 1024): Promise<unknown> {
  signal.throwIfAborted();
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing YouTube response body');
  let rejectAbort: (reason: unknown) => void = () => {};
  const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
  const onAbort = () => { rejectAbort(signal.reason); void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', onAbort, { once: true });
  let bytes = 0;
  const chunks: Uint8Array[] = [];
  try {
    signal.throwIfAborted();
    while (true) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new Error('YouTube response exceeds byte limit');
      chunks.push(value);
    }
    signal.throwIfAborted();
    const all = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) { all.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder().decode(all));
  } finally {
    signal.removeEventListener('abort', onAbort);
    void reader.cancel().catch(() => {});
  }
}
