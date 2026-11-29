import type { HostTokens } from '../link-reverse-mentions';

/** One regex-lane candidate. `namePresent` is decided in SQL: a stored name
 * that does not occur in its stream's title/description at all can never be
 * re-extracted, so that row needs no text to be judged a phantom. */
export interface RegexLaneCandidate {
  id: string;
  streamId: string;
  rawName: string;
  reviewStatus: 'pending' | 'approved' | 'rejected';
  namePresent: boolean;
}
export interface RegexLaneText {
  streamId: string;
  title: string;
  description: string;
  hostSlug: string;
  hostDisplayName: string | null;
}
export interface ReverseLaneCandidate {
  id: string;
  streamId: string;
  targetChannelId: string;
  matchedChannelId: string;
  anchorEpoch: number;
}
export interface ReverseLaneSource {
  id: string;
  channelId: string;
  title: string;
  description: string | null;
  anchorEpoch: number;
}
export type PhantomLane = 'regex' | 'reverse_mention';

/**
 * Native storage for `cleanup-phantom-collabs`. Reads are paged and
 * byte-bounded; the visitors are called once per page so a caller never holds
 * more than one page of stream text. `deletePhantoms` is one atomic statement
 * per call and removes only rows that still belong to `lane`.
 *
 * No method takes an AbortSignal, on purpose: the PostgreSQL command checks
 * its signal only between delete batches, and cancelling a delete whose
 * outcome is already decided would turn a committed batch into an error.
 * Each call is still bounded by the store's own deadline.
 */
export interface PhantomCleanupStore {
  phantomCleanupStorage: 'd1';
  regexCandidates(limit: number | null): Promise<RegexLaneCandidate[]>;
  regexTexts(streamIds: readonly string[], visit: (rows: RegexLaneText[]) => void): Promise<void>;
  reverseCandidates(limit: number | null): Promise<ReverseLaneCandidate[]>;
  reverseSources(
    anchors: ReadonlyArray<{ channelId: string; anchorEpoch: number }>,
    visit: (rows: ReverseLaneSource[]) => void,
  ): Promise<void>;
  hostTokens(): Promise<HostTokens[]>;
  deletePhantoms(lane: PhantomLane, ids: readonly string[]): Promise<number>;
}

export function assertPhantomCleanupStore(store: PhantomCleanupStore): void {
  const methods = ['regexCandidates', 'regexTexts', 'reverseCandidates', 'reverseSources', 'hostTokens', 'deletePhantoms'];
  if (store?.phantomCleanupStorage !== 'd1'
    || methods.some((key) => typeof (store as unknown as Record<string, unknown>)[key] !== 'function')) {
    throw new Error('A complete phantom cleanup store is required');
  }
}
