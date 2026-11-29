import type { ClipLanguage, ClipLanguageSource } from '@tsukimi/db';
import type { ClipPushEvent } from '@tsukimi/db/d1';
import type { ClipIngestStore } from './store';
import type { ClipRecoveryStore } from './rss-fallback-budget';

export interface ClipJobChannel {
  id: string; platformChannelId: string; uploadsPlaylistId: string | null;
  language: ClipLanguage | null; languageSource: ClipLanguageSource | null; displayName: string | null;
}
/** One runtime store is shared across jobs: quota caches, local reservations
 * and recovery-source locks must survive an individual channel/run.
 */
export interface ClipJobsStore extends ClipIngestStore {
  recovery: ClipRecoveryStore;
  selectChannels(kind: 'rss' | 'deep', limit: number, signal?: AbortSignal): Promise<ClipJobChannel[]>;
  stampRss(id: string, at: Date, signal?: AbortSignal): Promise<void>;
  /** One statement for 1–90 channels; an unknown outcome throws and is never retried. */
  stampRssMany(ids: readonly string[], at: Date, signal?: AbortSignal): Promise<void>;
  demoteUnlicensed(id: string, signal?: AbortSignal): Promise<void>;
  selectPush(limit: number, signal?: AbortSignal): Promise<ClipPushEvent[]>;
  settlePush(ids: readonly string[], signal?: AbortSignal): Promise<number>;
  repairOrphans(limit?: number, signal?: AbortSignal): Promise<number>;
  revisitHidden(options?: { limit?: number; dryRun?: boolean; signal?: AbortSignal }): Promise<{ examined: number; restored: number }>;
}
