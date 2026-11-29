/** Parse provider seconds/HTTP-date and Google RetryInfo without shortening it. */
export function providerRetryAfterMs(
  header: string | null,
  body: unknown,
  now = Date.now(),
): number | null {
  const delays: number[] = [];
  const addSeconds = (value: unknown) => {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return;
    const ms = Math.ceil(value * 1000);
    if (Number.isSafeInteger(ms)) delays.push(ms);
  };
  if (header?.trim()) {
    const seconds = Number(header);
    if (Number.isFinite(seconds)) addSeconds(seconds);
    else {
      const at = Date.parse(header);
      if (Number.isFinite(at)) delays.push(Math.max(0, at - now));
    }
  }
  if (body && typeof body === 'object') {
    const record = body as {
      retry_after?: unknown;
      error?: { details?: unknown };
    };
    addSeconds(record.retry_after);
    const details = record.error?.details;
    if (Array.isArray(details)) {
      for (const detail of details) {
        const delay = detail?.retryDelay;
        if (typeof delay === 'string' && /^\d+(?:\.\d+)?s$/.test(delay)) {
          addSeconds(Number(delay.slice(0, -1)));
        }
      }
    }
  }
  return delays.length ? Math.max(...delays) : null;
}
