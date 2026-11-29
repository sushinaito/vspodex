import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./log', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
import { log } from './log';
import {
  POLL_HEARTBEAT_INTERVAL_MS,
  POLL_HEARTBEAT_MONITOR,
  POLL_HEARTBEAT_MONITOR_CONFIG,
  POLL_HEARTBEAT_SAMPLE_MS,
  pollHeartbeatSelected,
  startPollHeartbeat,
} from './poll-heartbeat';

let health: { ok: boolean; dataReady: boolean; statusReady: boolean; lastSuccessfulTickAtMs: number | null };
let checkIn: ReturnType<typeof vi.fn>;
let controller: AbortController;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
  vi.mocked(log.info).mockClear();
  health = { ok: true, dataReady: true, statusReady: true, lastSuccessfulTickAtMs: null };
  checkIn = vi.fn();
  controller = new AbortController();
});
afterEach(() => { controller.abort(); vi.useRealTimers(); });

// The fake timers include performance, the heartbeat's monotonic clock.
const start = (enabled = true) => startPollHeartbeat({
  snapshot: () => health, signal: controller.signal, enabled, checkIn,
});
const advance = (ms: number) => vi.advanceTimersByTime(ms);

describe('poll-loop heartbeat', () => {
  it('checks in only after a successful tick, then at most every interval while healthy', () => {
    start();
    advance(POLL_HEARTBEAT_SAMPLE_MS * 4);
    expect(checkIn).not.toHaveBeenCalled(); // healthy by grace, but nothing polled yet
    health = { ok: true, dataReady: true, statusReady: true, lastSuccessfulTickAtMs: Date.now() };
    advance(POLL_HEARTBEAT_SAMPLE_MS);
    expect(checkIn).toHaveBeenCalledTimes(1);
    expect(checkIn).toHaveBeenCalledWith({ monitorSlug: POLL_HEARTBEAT_MONITOR, status: 'ok' }, POLL_HEARTBEAT_MONITOR_CONFIG);
    advance(POLL_HEARTBEAT_INTERVAL_MS - POLL_HEARTBEAT_SAMPLE_MS);
    expect(checkIn).toHaveBeenCalledTimes(1);
    advance(POLL_HEARTBEAT_SAMPLE_MS);
    expect(checkIn).toHaveBeenCalledTimes(2);
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledWith('poll heartbeat: first Sentry check-in submitted', { monitor: 'poll-loop' });
  });

  it('goes silent while the loop is unhealthy and resumes promptly on recovery', () => {
    health = { ok: true, dataReady: true, statusReady: true, lastSuccessfulTickAtMs: Date.now() };
    start();
    advance(POLL_HEARTBEAT_SAMPLE_MS);
    expect(checkIn).toHaveBeenCalledTimes(1);
    health = { ...health, ok: false }; // stalled, or a deferred database-wide stall
    advance(POLL_HEARTBEAT_INTERVAL_MS * 4);
    expect(checkIn).toHaveBeenCalledTimes(1);
    health = { ...health, ok: true };
    advance(POLL_HEARTBEAT_SAMPLE_MS);
    expect(checkIn).toHaveBeenCalledTimes(2);
  });

  it.each(['dataReady', 'statusReady'] as const)(
    'stops healthy check-ins when %s fails despite successful loop ticks, then recovers', (field) => {
      health = { ok: true, dataReady: true, statusReady: true, lastSuccessfulTickAtMs: Date.now() };
      start();
      advance(POLL_HEARTBEAT_SAMPLE_MS);
      expect(checkIn).toHaveBeenCalledTimes(1);
      health[field] = false;
      advance(POLL_HEARTBEAT_INTERVAL_MS * 4);
      expect(checkIn).toHaveBeenCalledTimes(1);
      health[field] = true;
      advance(POLL_HEARTBEAT_SAMPLE_MS);
      expect(checkIn).toHaveBeenCalledTimes(2);
      advance(POLL_HEARTBEAT_INTERVAL_MS - POLL_HEARTBEAT_SAMPLE_MS);
      expect(checkIn).toHaveBeenCalledTimes(2);
    },
  );

  it('keeps its cadence on the monotonic clock when the wall clock jumps backwards', () => {
    health = { ok: true, dataReady: true, statusReady: true, lastSuccessfulTickAtMs: Date.now() };
    start();
    advance(POLL_HEARTBEAT_SAMPLE_MS);
    expect(checkIn).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() - 20 * 60_000); // wall clock back 20 minutes
    advance(POLL_HEARTBEAT_INTERVAL_MS);
    expect(checkIn).toHaveBeenCalledTimes(2);
  });

  it('removes its abort listener when stopped directly', () => {
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const stop = start();
    stop();
    expect(remove).toHaveBeenCalledWith('abort', stop);
  });

  it('stops on shutdown and on its stop function', () => {
    health = { ok: true, dataReady: true, statusReady: true, lastSuccessfulTickAtMs: Date.now() };
    const stop = start();
    advance(POLL_HEARTBEAT_SAMPLE_MS);
    stop();
    advance(POLL_HEARTBEAT_INTERVAL_MS * 3);
    expect(checkIn).toHaveBeenCalledTimes(1);
    controller = new AbortController();
    start();
    controller.abort();
    advance(POLL_HEARTBEAT_INTERVAL_MS * 3);
    expect(checkIn).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is inert when disabled or already aborted', () => {
    health = { ok: true, dataReady: true, statusReady: true, lastSuccessfulTickAtMs: Date.now() };
    start(false);
    controller.abort();
    start();
    advance(POLL_HEARTBEAT_INTERVAL_MS * 2);
    expect(checkIn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never throws into the daemon when the snapshot or the check-in call throws', () => {
    health = { ok: true, dataReady: true, statusReady: true, lastSuccessfulTickAtMs: Date.now() };
    checkIn.mockImplementationOnce(() => { throw new Error('synchronous SDK error'); });
    start();
    expect(() => advance(POLL_HEARTBEAT_SAMPLE_MS)).not.toThrow();
    advance(POLL_HEARTBEAT_SAMPLE_MS); // a call that threw is retried at the next sample
    expect(checkIn).toHaveBeenCalledTimes(2);
    const broken = startPollHeartbeat({ snapshot: () => { throw new Error('boom'); }, signal: controller.signal, enabled: true, checkIn });
    expect(() => advance(POLL_HEARTBEAT_SAMPLE_MS)).not.toThrow();
    broken();
  });

  it('pins the monitor configuration: 5-minute interval and margin, two misses before an issue', () => {
    expect(POLL_HEARTBEAT_MONITOR_CONFIG).toMatchObject({
      schedule: { type: 'interval', value: 5, unit: 'minute' },
      checkinMargin: 5, failureIssueThreshold: 2, recoveryThreshold: 1,
    });
    expect(POLL_HEARTBEAT_INTERVAL_MS).toBe(5 * 60_000);
  });
});

describe('the single free cron monitor', () => {
  it.each([
    [undefined, true], ['', true], ['  ', true], ['poll-loop', true], [' poll-loop ', true],
    ['refresh-channel-playlists', false], ['cleanup-phantom-collabs', false],
  ])('SENTRY_CRON_MONITOR_JOB=%j selects the poll heartbeat: %s', (value, selected) => {
    expect(pollHeartbeatSelected(value === undefined ? {} : { SENTRY_CRON_MONITOR_JOB: value })).toBe(selected);
  });
});
