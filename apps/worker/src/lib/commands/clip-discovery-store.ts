import type { QuotaSnapshot } from '../quota';
import type { ClipQuotaBudget } from '../clip/quota';

export interface ClipChannelCandidate {
  platformChannelId: string;
  displayName: string | null;
  licenseNumber: string | null;
  licenseAgency: string | null;
  licenseVerifiedAt: Date;
  uploadsPlaylistId: string | null;
  discoveredVia: 'search' | 'description-link';
}

/**
 * Native storage for `discover-clip-channels`. The quota snapshot and the
 * per-run budget are the shared clip ones, so discovery, the RSS sweep and the
 * daily poll keep spending from one allowance.
 */
export interface ClipDiscoveryStore {
  clipDiscoveryStorage: 'd1';
  quotaSnapshot(): Promise<QuotaSnapshot>;
  createBudget(maxUnits?: number): ClipQuotaBudget;
  /** Channel ids linked from the newest stored clip descriptions; the set
   * iterates in the order the PostgreSQL command first meets them. Extracted
   * in SQL: the descriptions themselves never leave the database. */
  minedChannelIds(signal: AbortSignal): Promise<Set<string>>;
  /** The subset of `ids` that is a roster YouTube channel or already a clip
   * channel (any review status). */
  knownChannelIds(ids: readonly string[], signal: AbortSignal): Promise<Set<string>>;
  /** Queue one verified candidate for review. One atomic statement; an
   * existing row wins, exactly like the source's ON CONFLICT DO NOTHING. */
  queueChannel(candidate: ClipChannelCandidate, signal: AbortSignal): Promise<void>;
}

export function assertClipDiscoveryStore(store: ClipDiscoveryStore): void {
  const methods = ['quotaSnapshot', 'createBudget', 'minedChannelIds', 'knownChannelIds', 'queueChannel'];
  if (store?.clipDiscoveryStorage !== 'd1'
    || methods.some((key) => typeof (store as unknown as Record<string, unknown>)[key] !== 'function')) {
    throw new Error('A complete clip discovery store is required');
  }
}
