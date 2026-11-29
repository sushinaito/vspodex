import type { ClassifierInputStore } from './input-store';
import type { NativeClassifierIdentityStore } from './identity-store';
import type { NativeClassificationWriter } from './write';
import type { NativeReverseMentionStore } from '../reverse-mention-store';
import type { NativeExternalLiveRuntime } from '../d1-external-live-runtime';

/** One explicitly supplied native store for every classifier/maintenance lane.
 * The daemon must retain this instance so its caches and throttles are shared.
 */
export interface NativeClassifierRuntime extends
  ClassifierInputStore, NativeClassifierIdentityStore, NativeClassificationWriter,
  NativeReverseMentionStore, NativeExternalLiveRuntime {
  /** Settle existing fire-and-forget demand; never retry an uncertain write. */
  drainDemandWrites(): Promise<void>;
}
