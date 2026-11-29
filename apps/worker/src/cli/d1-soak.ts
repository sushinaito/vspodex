/**
 * tsukimi-worker d1-soak --minutes N (1-360): the staging replay soak of the
 * worker-batching plan (section 6C). It runs the producers serve runs, at
 * serve's intervals, against staging D1 only: the poll loop with status frames,
 * the clip RSS sweep, and the clip push and notification drains. No chat
 * ingest, classifier, WebSub renewal, Cursor, daily jobs or reviewer endpoints,
 * and no external-live lanes, whatever EXTERNAL_LIVE_PAGES_ENABLED says: the
 * mirror holds no external account and Twitch is refused, so every claim would
 * be written back to staging as unavailable with a 20-minute backoff. Their
 * cost (one claim batch per lane pass) is measured locally instead.
 *
 * prepareD1Soak runs before Sentry, the backend or any adapter exists: it
 * refuses a non-staging D1 URL and any provider credential, webhook,
 * PostgreSQL URL or DSN, then routes every fetch (lib/soak/provider-router).
 * YouTube Data API answers come from a mirror of stored staging rows, after
 * real staging admissions. The summary log line is the soak artifact's source.
 */
import { assertNativeWorkerRuntime, type NativeWorkerRuntime } from '../lib/d1-worker-runtime';
import { installWorkerYouTubeQuotaRuntime } from '../lib/youtube-quota-runtime';
import { assertSoakEnvironment, createProviderRouter, SOAK_YOUTUBE_KEY, type ProviderRouter } from '../lib/soak/provider-router';
import { d1TransportMeter, withD1Label } from '../lib/d1-transport-meter';
import { runPeriodic } from '../lib/run-periodic';
import { runtimeIdentity } from '../lib/runtime-identity';
import { drainClipPushes } from '../lib/clip/push-drain';
import { drainNotifications } from '../lib/discord-notify';
import { log } from '../lib/log';
import { runPoll } from './poll';
import { runSweepClips } from './sweep-clips';
import { serveCadence } from './serve';

export const SOAK_MAX_MINUTES = 360;
const USAGE = 'Usage: tsukimi-worker d1-soak --minutes <1-360>';

export function parseD1SoakArgs(args: string[]): { minutes: number } {
  if (args.length !== 2 || args[0] !== '--minutes' || !/^\d+$/.test(args[1] ?? '')) throw new Error(USAGE);
  const minutes = Number(args[1]);
  if (minutes < 1 || minutes > SOAK_MAX_MINUTES) throw new Error(USAGE);
  return { minutes };
}

/** Refuse, then route: nothing is installed unless every check passes. */
export function prepareD1Soak(env: NodeJS.ProcessEnv, args: string[], network: typeof fetch = globalThis.fetch) {
  const { minutes } = parseD1SoakArgs(args);
  assertSoakEnvironment(env);
  // The adapter needs a key; this one only ever reaches the local mirror.
  env.YOUTUBE_API_KEYS = SOAK_YOUTUBE_KEY;
  env.STREAM_CLASSIFY_ENABLED = 'false';
  env.ENABLE_CHAT_INGEST = 'false';
  const previous = globalThis.fetch;
  const router = createProviderRouter({ network: network.bind(globalThis) });
  globalThis.fetch = router.fetch;
  return { minutes, router, restore: () => { globalThis.fetch = previous; } };
}

export async function runD1Soak({ runtime, signal, minutes, router }: {
  runtime: NativeWorkerRuntime; signal: AbortSignal; minutes: number; router: Pick<ProviderRouter, 'setMirror' | 'counts'>;
}) {
  if (!runtime || runtime.storage !== 'd1') throw new Error('d1-soak requires the native D1 runtime');
  assertNativeWorkerRuntime(runtime);
  // A plain timer (not AbortSignal.timeout) so the cap is one owned deadline.
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(new Error('d1-soak time limit')), minutes * 60_000);
  const onAbort = () => stop.abort(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();
  const deadline = stop.signal;
  const pending = new Set<Promise<unknown>>();
  const own = <T>(work: () => Promise<T>): Promise<T> => {
    const promise = Promise.resolve().then(work);
    pending.add(promise);
    void promise.then(() => pending.delete(promise), () => pending.delete(promise));
    return promise;
  };
  try {
    const source = await withD1Label('soak', () => runtime.commands.soakMirror.read(deadline));
    router.setMirror(source);
    log.info('d1-soak: mirror loaded', { minutes, channels: source.channels.length, streams: source.streams.length });
    installWorkerYouTubeQuotaRuntime(runtime.poll.quota);
    const poll = own(() => runPoll({ signal: deadline, runtime: runtime.poll }));
    const stops = [
      runPeriodic(() => own(() => runSweepClips({ signal: deadline, store: runtime.clips })),
        { label: 'clip sweep', intervalMs: serveCadence.clipSweepMs, firstRunDelayMs: serveCadence.clipSweepFirstRunMs, signal: deadline }),
      runPeriodic(() => own(() => drainClipPushes({ signal: deadline, store: runtime.clips })),
        { label: 'clip push drain', intervalMs: serveCadence.clipPushMs, signal: deadline }),
      runPeriodic(() => own(() => drainNotifications({ signal: deadline, store: runtime.notifications })),
        { label: 'notification drain', intervalMs: serveCadence.notifyMs, signal: deadline }),
    ];
    await new Promise<void>(resolve => {
      if (deadline.aborted) return resolve();
      deadline.addEventListener('abort', () => resolve(), { once: true });
    });
    for (const stopProducer of stops) stopProducer();
    await Promise.allSettled([poll, ...pending]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    stop.abort();
    await Promise.allSettled([...pending]);
    await runtime.poll.classifier.drainDemandWrites();
    await runtime.poll.quota.drain();
  }
  const summary = { minutes, release: runtimeIdentity(), meter: d1TransportMeter.snapshot(), router: router.counts() };
  log.info('d1-soak: summary', summary);
  return summary;
}
