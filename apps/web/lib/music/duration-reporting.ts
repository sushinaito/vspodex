/** Client-side admission only. The server action independently authorizes every write. */
export interface DurationReport {
  performanceId: string;
  durationSeconds: number;
}
export type DurationReportResult =
  | { ok: true; updated: boolean }
  | { ok: false; code: 'INVALID_INPUT' | 'FORBIDDEN' | 'RATE_LIMITED' | 'NOT_FOUND' | 'UNAVAILABLE'; error: string };

const skipped: DurationReportResult = { ok: true, updated: false };
const COOLDOWN_MS = 5 * 60 * 1000;
const MAX_REMEMBERED_REPORTS = 64;

/** One in-flight request, one pending observation and a bounded success cache.
 * No timer, polling, or failure-driven retry. A new observation after cooldown
 * may try again; an initial observation can wait for the existing profile read.
 */
export function createDurationReporter(
  send: (input: DurationReport) => Promise<DurationReportResult>,
  now: () => number = Date.now,
) {
  type Viewer = { id: string; admin: boolean; forbidden: boolean };
  let viewer: Viewer | null = null;
  let latest: { viewer: Viewer; input: DurationReport } | null = null;
  let inFlight = false;
  let retryAfter = 0;
  const completed = new Map<string, true>();
  const keyOf = (input: DurationReport) => `${input.performanceId}:${input.durationSeconds}`;

  async function flush(): Promise<DurationReportResult> {
    const candidate = latest;
    const admittedViewer = viewer;
    if (!candidate || !admittedViewer || candidate.viewer !== admittedViewer || !admittedViewer.admin || admittedViewer.forbidden
      || inFlight || now() < retryAfter || completed.has(keyOf(candidate.input))) return skipped;
    latest = null;
    inFlight = true;
    let result: DurationReportResult;
    try {
      result = await send(candidate.input);
    } catch {
      result = { ok: false, code: 'UNAVAILABLE', error: 'Duration persistence unavailable.' };
    } finally {
      inFlight = false;
    }
    // Late responses cannot suspend another identity or clear its cooldown/cache.
    if (viewer !== admittedViewer) {
      if (latest) void flush();
      return result;
    }
    if (result.ok) {
      completed.set(keyOf(candidate.input), true);
      if (completed.size > MAX_REMEMBERED_REPORTS) completed.delete(completed.keys().next().value!);
      // Only a newer observation is drained; never resubmit a failed request.
      if (latest) void flush();
    } else if (result.code === 'FORBIDDEN') {
      admittedViewer.forbidden = true;
      latest = null;
    } else {
      retryAfter = now() + COOLDOWN_MS;
    }
    return result;
  }

  return {
    setIdentity(id: string | null) {
      if ((viewer?.id ?? null) === id) return;
      viewer = id ? { id, admin: false, forbidden: false } : null;
      latest = null;
      completed.clear();
      retryAfter = 0;
    },
    confirmIdentity(id: string, isAdmin: boolean) {
      if (viewer?.id !== id) return;
      viewer.admin = isAdmin;
      viewer.forbidden = false;
      if (!isAdmin) latest = null;
      else void flush();
    },
    report(input: unknown): Promise<DurationReportResult> {
      const report = input as Partial<DurationReport> | null;
      if (!report || typeof report.performanceId !== 'string'
        || typeof report.durationSeconds !== 'number' || !Number.isInteger(report.durationSeconds)
        || report.durationSeconds < 1 || report.durationSeconds > 43200) {
        return Promise.resolve({ ok: false, code: 'INVALID_INPUT', error: 'Invalid input.' });
      }
      if (!viewer || viewer.forbidden) return Promise.resolve(skipped);
      latest = { viewer, input: { performanceId: report.performanceId, durationSeconds: report.durationSeconds } };
      return flush();
    },
  };
}
