import { PlatformError } from '../types';

export type YouTubeQuotaBucket = 'ordinary' | 'search';
export interface YouTubeAdmissionRequest {
  bucket: YouTubeQuotaBucket;
  keySuffix: string;
  attempts: number;
}

/** Returned only after the independent admission transaction has committed. */
export interface YouTubeAdmissionReceipt extends YouTubeAdmissionRequest {
  legacy: boolean;
  serverNowMs: number;
  expiresAtMs: number;
  day: string;
  chargedDays: readonly string[];
}

export interface AdmissionClock {
  monotonic(): number;
  wall(): number;
}
const clock: AdmissionClock = { monotonic: () => performance.now(), wall: () => Date.now() };
export const admissionClock = clock;
const unhealthy = new WeakMap<AdmissionClock, string>();
export function youtubeTransportHealth(): string | null { return unhealthy.get(clock) ?? null; }
export function assertYouTubeTransportHealthy(source: AdmissionClock = clock): void {
  const reason=unhealthy.get(source);
  if (reason) throw new PlatformError('YouTube transport requires reconciliation: '+reason, undefined, 'transport_unhealthy');
}
export function failYouTubeTransport(reason: string, source: AdmissionClock = clock): never {
  // Later frame/admission guards must not erase the initiating measurements.
  const firstReason = unhealthy.get(source) ?? reason;
  unhealthy.set(source, firstReason);
  throw new PlatformError('YouTube transport failure: '+firstReason, undefined, 'transport_unhealthy');
}

export interface AdmissionStartedAt { monotonic: number; wall: number }
export function admissionStartedAt(source: AdmissionClock = clock): AdmissionStartedAt {
  return { monotonic: source.monotonic(), wall: source.wall() };
}

function denied(message: string): never {
  throw new PlatformError(`YouTube admission denied: ${message}`, undefined, 'quota_exceeded');
}

/**
 * In-memory, single-use dispatch authority. Never cache/serialize the instance.
 * Using the entire SQL round trip in the time estimate is conservative: the
 * server's clock sample was taken after our request started, not before it.
 */
export class YouTubeDispatchAuthorization {
  private remaining: number;

  constructor(
    readonly receipt: Readonly<YouTubeAdmissionReceipt>,
    private readonly startedAt: AdmissionStartedAt,
    private readonly source: AdmissionClock = clock,
  ) {
    if (!receipt || !['ordinary', 'search'].includes(receipt.bucket)
      || typeof receipt.legacy !== 'boolean'
      || !Number.isSafeInteger(receipt.attempts) || receipt.attempts < 1 || receipt.attempts > 2
      || !Number.isFinite(receipt.serverNowMs) || !Number.isFinite(receipt.expiresAtMs)
      || receipt.expiresAtMs <= receipt.serverNowMs || receipt.expiresAtMs - receipt.serverNowMs > 10_000
      || !/^\d{4}-\d{2}-\d{2}$/.test(receipt.day)
      || !Array.isArray(receipt.chargedDays) || receipt.chargedDays.length > 2
      || (!receipt.legacy && !receipt.chargedDays.includes(receipt.day))
      || typeof receipt.keySuffix !== 'string' || receipt.keySuffix.length !== 6) denied('invalid receipt');
    this.receipt = Object.freeze({ ...receipt, chargedDays: Object.freeze([...receipt.chargedDays]) });
    this.remaining = receipt.attempts;
  }

  /** Discard unused authority after an ambiguous request; committed debits stay spent. */
  retire(): void { this.remaining = 0; }

  /** Call immediately before fetch, with no intervening await. */
  consume(bucket: YouTubeQuotaBucket, keySuffix: string): { legacy: boolean } {
    assertYouTubeTransportHealthy(this.source);
    const mono = this.source.monotonic() - this.startedAt.monotonic;
    const wall = this.source.wall() - this.startedAt.wall;
    if (!Number.isFinite(mono) || !Number.isFinite(wall) || mono < 0 || wall < 0
      || Math.abs(wall - mono) > 5_000) failYouTubeTransport('clock discontinuity',this.source);
    if (this.receipt.serverNowMs + Math.max(mono, wall) + 50 >= this.receipt.expiresAtMs) denied('expired permit');
    if (this.remaining <= 0 || this.receipt.bucket !== bucket || this.receipt.keySuffix !== keySuffix) denied('spent or mismatched permit');
    this.remaining -= 1;
    return { legacy: this.receipt.legacy };
  }
}

export type YouTubeAdmission = (request: YouTubeAdmissionRequest, signal?: AbortSignal) => Promise<YouTubeDispatchAuthorization>;

/** SQL wire projection binds caller-known identity/count without repeating it. */
export function decodeYouTubeAdmission(wire: unknown, request: YouTubeAdmissionRequest): YouTubeAdmissionReceipt {
  if (!Array.isArray(wire) || wire.length !== 5) denied('invalid wire receipt');
  const [legacy, serverNowMs, expiresAtMs, day, chargedDays] = wire;
  return { ...request, legacy, serverNowMs, expiresAtMs, day, chargedDays };
}
