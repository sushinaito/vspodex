import { afterEach, describe, expect, it, vi } from 'vitest';

import { isBenignWorkerError } from './sentry';

/**
 * These assertions are the difference between a useful signal and a spent
 * quota. The worker shares a 5K/month org-level Sentry allowance with the web
 * app, and this worker produces error-shaped output while operating correctly
 * — so both directions matter: letting noise through burns the web app's
 * budget, and over-filtering silently blinds us to real faults.
 */
describe('isBenignWorkerError', () => {
  describe('filters what is working as designed', () => {
    it('treats a watchdog restart as benign', () => {
      // The watchdog restarting a stalled poll loop IS the self-heal; reporting
      // it would report a success.
      expect(
        isBenignWorkerError(undefined, 'serve: poll watchdog detected a stalled loop; restarting'),
      ).toBe(true);
    });

    it('treats shutdown aborts as benign', () => {
      // SIGTERM aborts in-flight ticks by design, ~4x/day on Render's free tier.
      expect(isBenignWorkerError(new Error('The operation was aborted'))).toBe(true);
      expect(isBenignWorkerError(Object.assign(new Error('aborted'), { name: 'AbortError' }))).toBe(
        true,
      );
      expect(isBenignWorkerError(undefined, 'durable-schedule: aborted mid-run')).toBe(true);
    });

    it('treats sockets torn down during shutdown as benign', () => {
      expect(isBenignWorkerError(new Error('CONNECTION_ENDED'))).toBe(true);
      expect(isBenignWorkerError(new Error('Connection terminated unexpectedly'))).toBe(true);
    });
  });

  describe('lets real faults through', () => {
    it('does not filter an ordinary programming error', () => {
      expect(isBenignWorkerError(new TypeError("Cannot read properties of undefined"))).toBe(false);
    });

    it('does not filter a thrown non-Error object', () => {
      // Platform adapters throw response-shaped objects — the case that logged
      // "[object Object]" for hours. It must still reach Sentry.
      expect(isBenignWorkerError({ status: 500, body: 'upstream exploded' })).toBe(false);
    });

    it('does not filter a genuine statement timeout', () => {
      // Superficially similar to shutdown noise, but a real signal: this is how
      // pooler wedging surfaces, and it must not be swallowed.
      expect(isBenignWorkerError(new Error('canceling statement due to statement timeout'))).toBe(
        false,
      );
    });

    it('does not filter a job failure', () => {
      expect(isBenignWorkerError(new Error('quota exceeded'), 'durable-schedule: job failed')).toBe(
        false,
      );
    });
  });
});

/**
 * The SDK's dedupe integration drops an event equal to the one before it, and
 * equal means exception, fingerprint and stack: extras never count. A second
 * stream's identical event would vanish with no error anywhere, so these run
 * the real SDK with only the transport replaced; the D1 suites stub this file.
 */
describe('captureWorkerError through the real SDK', () => {
  type Delivered = { extra?: Record<string, unknown>; fingerprint?: string[] };

  afterEach(() => {
    vi.doUnmock('@sentry/node');
    vi.doUnmock('./log');
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  async function deliver(fingerprints: (string[] | undefined)[]): Promise<Delivered[]> {
    vi.resetModules();
    vi.stubEnv('SENTRY_DSN', 'https://public@127.0.0.1:9/1');
    const delivered: Delivered[] = [];
    vi.doMock('./log', () => ({ log: { error: () => undefined } }));
    vi.doMock('@sentry/node', async (importOriginal) => {
      const actual = await importOriginal<typeof import('@sentry/node')>();
      return {
        ...actual,
        init: (options: Parameters<typeof actual.init>[0]) => actual.init({
          ...options,
          transport: () => ({
            send: async (envelope) => {
              for (const [header, item] of envelope[1] as unknown as [{ type: string }, Delivered][]) {
                if (header.type === 'event') delivered.push(item);
              }
              return {};
            },
            flush: async () => true,
          }),
        }),
      };
    });
    const { captureWorkerError, flushSentry, initSentry } = await import('./sentry');
    initSentry('test');
    for (const [n, fingerprint] of fingerprints.entries()) {
      captureWorkerError('same message', new Error('same error'), { n }, fingerprint);
    }
    await flushSentry();
    return delivered;
  }

  it('delivers one event per fingerprint when everything else is identical', async () => {
    // The SDK processes each capture asynchronously, so delivery order is not capture order.
    const delivered = (await deliver([['capped', 'stream-1'], ['capped', 'stream-2']]))
      .sort((a, b) => Number(a.extra?.n) - Number(b.extra?.n));
    expect(delivered.map((event) => event.extra?.n)).toEqual([0, 1]);
    expect(delivered.map((event) => event.fingerprint)).toEqual([['capped', 'stream-1'], ['capped', 'stream-2']]);
  });

  it('collapses identical events without a fingerprint, whatever their fields say', async () => {
    expect(await deliver([undefined, undefined, undefined])).toHaveLength(1);
  });
});
