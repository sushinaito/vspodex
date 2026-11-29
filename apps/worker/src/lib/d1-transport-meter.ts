/**
 * Worker request meter (R6). Every D1 statement or batch the daemon sends is
 * one Cloudflare Worker request, so this counts the remote client's HTTPS
 * attempts per producer label, since boot and per hour, from memory only.
 * It observes after each attempt settles and never sends, retries or delays.
 *
 * Labels ride AsyncLocalStorage and are entered only once a meter is attached,
 * which only the D1 backend does: on PostgreSQL withD1Label is a plain call.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { setD1OperationLabel } from '@tsukimi/db/d1';
import { remoteD1Failure } from '@tsukimi/db/d1/remote';
import { setD1FailureReader } from './d1-failure-reader';
import { log } from './log';

/** What the remote D1 client reports per attempt (createRemoteD1 onDispatch). */
export interface D1DispatchEvent { mode: string; statements: number; bytes: number; ok: boolean; ms: number }
interface Counter { requests: number; statements: number; failures: number; bytes: number }

export const DEFAULT_D1_MONTHLY_REQUEST_WARN = 4_500_000;
const HOUR_MS = 3_600_000;
const MONTH_MS = 30 * 24 * HOUR_MS;
/** Labels are static producer names; the cap only guards a mistake. */
const MAX_LABELS = 64;
const LATENCY_SAMPLES = 512;

/** D1_MONTHLY_REQUEST_WARN: a positive integer, else the 4.5M default. */
export function d1MonthlyRequestWarn(raw = process.env.D1_MONTHLY_REQUEST_WARN): number {
  const value = raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_D1_MONTHLY_REQUEST_WARN;
}

const counter = (): Counter => ({ requests: 0, statements: 0, failures: 0, bytes: 0 });
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;
function add(into: Counter, event: D1DispatchEvent): void {
  into.requests += 1;
  into.statements += count(event.statements);
  into.bytes += count(event.bytes);
  if (event.ok !== true) into.failures += 1;
}
function percentile(samples: number[], p: number): number | null {
  if (!samples.length) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length, Math.max(1, Math.ceil(p * sorted.length))) - 1]!;
}

export function createD1TransportMeter(options: {
  now?: () => number; warnMonthlyRequests?: number; log?: Pick<typeof log, 'info' | 'warn'>;
} = {}) {
  const now = options.now ?? Date.now;
  const warnAt = options.warnMonthlyRequests ?? d1MonthlyRequestWarn();
  const logger = options.log ?? log;
  const startedAt = now();
  const total = counter();
  const labels = new Map<string, Counter & { latency: number[]; next: number }>();
  let hour = { startedAt, ...counter(), labels: new Map<string, number>() };
  let lastHour: (Counter & { startedAt: number; endedAt: number; projectedMonthlyRequests: number }) | null = null;

  /** Close the hour once it has passed: log it, then open the current one. */
  function roll(at: number): void {
    if (at - hour.startedAt < HOUR_MS) return;
    const endedAt = hour.startedAt + HOUR_MS;
    const projectedMonthlyRequests = Math.round(hour.requests * MONTH_MS / HOUR_MS);
    lastHour = { startedAt: hour.startedAt, endedAt, requests: hour.requests, statements: hour.statements,
      failures: hour.failures, bytes: hour.bytes, projectedMonthlyRequests };
    const fields = { hourStartedAt: new Date(hour.startedAt).toISOString(), requests: hour.requests, statements: hour.statements,
      failures: hour.failures, bytes: hour.bytes, labels: Object.fromEntries(hour.labels), projectedMonthlyRequests, warnMonthlyRequests: warnAt };
    if (projectedMonthlyRequests > warnAt) logger.warn('d1.transport: hourly', { ...fields, warning: 'projected monthly D1 transport requests above D1_MONTHLY_REQUEST_WARN' });
    else logger.info('d1.transport: hourly', fields);
    hour = { startedAt: startedAt + Math.floor((at - startedAt) / HOUR_MS) * HOUR_MS, ...counter(), labels: new Map() };
  }

  return {
    record(event: D1DispatchEvent, label = 'unlabeled'): void {
      const at = now();
      roll(at);
      const key = labels.has(label) || labels.size < MAX_LABELS ? label : 'other';
      let entry = labels.get(key);
      if (!entry) { entry = { ...counter(), latency: [], next: 0 }; labels.set(key, entry); }
      add(total, event); add(entry, event); add(hour, event);
      hour.labels.set(key, (hour.labels.get(key) ?? 0) + 1);
      if (typeof event.ms === 'number' && Number.isFinite(event.ms) && event.ms >= 0) {
        // A fixed ring: recent round trips, bounded memory.
        entry.latency[entry.next % LATENCY_SAMPLES] = event.ms;
        entry.next += 1;
      }
    },
    /** In-memory only: safe for /monitor and the soak summary. */
    snapshot() {
      const at = now();
      roll(at);
      return {
        since: new Date(startedAt).toISOString(),
        uptimeS: Math.floor((at - startedAt) / 1000),
        warnMonthlyRequests: warnAt,
        total: { ...total },
        labels: Object.fromEntries([...labels].map(([key, entry]) => [key, { requests: entry.requests, statements: entry.statements,
          failures: entry.failures, bytes: entry.bytes, p50Ms: percentile(entry.latency, 0.5), p99Ms: percentile(entry.latency, 0.99) }])),
        hour: { startedAt: new Date(hour.startedAt).toISOString(), requests: hour.requests, statements: hour.statements,
          failures: hour.failures, bytes: hour.bytes },
        lastHour: lastHour && { ...lastHour, startedAt: new Date(lastHour.startedAt).toISOString(), endedAt: new Date(lastHour.endedAt).toISOString() },
      };
    },
  };
}
export type D1TransportMeter = ReturnType<typeof createD1TransportMeter>;

const labels = new AsyncLocalStorage<string>();
let attached = false;

/** Run `fn` as producer `label`. A plain call until a meter is attached. */
export function withD1Label<T>(label: string, fn: () => T): T {
  return attached ? labels.run(label, fn) : fn();
}
export function currentD1Label(): string | undefined {
  return attached ? labels.getStore() : undefined;
}

/** The process meter: /monitor d1Transport and the soak summary read it. */
export const d1TransportMeter = createD1TransportMeter();

/** Called by the D1 backend only. Returns the remote client's onDispatch. */
export function attachD1TransportMeter(meter: D1TransportMeter = d1TransportMeter): (event: D1DispatchEvent) => void {
  attached = true;
  setD1OperationLabel(() => labels.getStore());
  setD1FailureReader(remoteD1Failure);
  return event => meter.record(event, labels.getStore());
}
