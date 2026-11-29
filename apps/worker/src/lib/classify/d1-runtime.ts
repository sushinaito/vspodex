import type { AnyD1Database } from 'drizzle-orm/d1';
import type { WorkerYouTubeQuotaRuntime } from '../youtube-quota-runtime';
import type { NativeClassifierRuntime } from './runtime-store';
import { createD1ClassifierInputStore } from './d1-input-store';
import { createD1ClassifierIdentityStore } from './d1-identity';
import { createD1ClassificationWriter } from './d1-write';
import { createD1ReverseMentionStore } from '../d1-reverse-mentions';
import { createD1ExternalLiveRuntime } from '../d1-external-live-runtime';

type Binding = Pick<AnyD1Database, 'prepare' | 'batch'>;

/** Inert composition: no environment switch, provider call or database access.
 * The future daemon bootstrap supplies the same quota runtime installed on its
 * provider adapter, and keeps the existing independent dispatch schedules.
 */
export function createD1ClassifierRuntime(
  binding: Binding,
  options: { textProfile: string; quota: WorkerYouTubeQuotaRuntime },
): NativeClassifierRuntime {
  const identity = createD1ClassifierIdentityStore(binding, options);
  const writer = createD1ClassificationWriter(binding, options);
  const mentions = createD1ReverseMentionStore(binding, options);
  const external = createD1ExternalLiveRuntime(binding, options.quota);
  const pending = new Set<Promise<void>>();

  return {
    ...createD1ClassifierInputStore(binding),
    ...identity,
    ...writer,
    ...mentions,
    ...external,
    request(person, platform) {
      const work = external.request(person, platform);
      pending.add(work);
      // The original promise propagates errors to its caller for logging.
      // Both completion handlers settle, avoiding an unhandled finally chain.
      void work.then(() => pending.delete(work), () => pending.delete(work));
      return work;
    },
    async drainDemandWrites() {
      await Promise.allSettled([...pending]);
    },
  };
}
