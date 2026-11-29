import type { Platform } from '@tsukimi/db';

export type PollDataOutcome =
  | 'success'
  | 'adapter_failed'
  | 'write_failed'
  | 'quota_deferred'
  | 'locked';

/** Provider/data readiness is separate from process liveness and its watchdog. */
export function createPollDataMonitor() {
  const links = new Map<
    string,
    {
      platform: Platform;
      outcome: PollDataOutcome;
      failures: number;
      at: number;
    }
  >();
  return {
    record(platform: Platform, linkId: string, outcome: PollDataOutcome, now = Date.now()) {
      if (outcome === 'locked') return;
      const key = `${platform}:${linkId}`;
      const previous = links.get(key);
      links.delete(key);
      links.set(key, {
        platform,
        outcome,
        at: now,
        failures:
          outcome === 'adapter_failed' || outcome === 'write_failed'
            ? (previous?.failures ?? 0) + 1
            : 0,
      });
      // Roster-sized state; do not grow with an unlimited removed-link history.
      if (links.size > 2000) links.delete(links.keys().next().value!);
    },
    snapshot(now = Date.now()) {
      const platforms = (['youtube', 'twitch'] as const).map((platform) => {
        // Removed links eventually expire without a new DB read/probe.
        const current = [...links.values()].filter(
          (r) => r.platform === platform && now - r.at < 24 * 3600_000,
        );
        const failed = current.filter((r) => r.failures >= 3).length;
        return {
          platform,
          observed: current.length,
          degraded: failed > 0,
          failedLinks: failed,
          quotaDeferredLinks: current.filter((r) => r.outcome === 'quota_deferred').length,
        };
      });
      return { ready: platforms.every((p) => !p.degraded), platforms };
    },
  };
}

export const pollDataMonitor = createPollDataMonitor();
