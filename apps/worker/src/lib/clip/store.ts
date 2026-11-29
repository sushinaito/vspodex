import { clipChannel, clipVideo, clipVideoTalent, eq, and, inArray, sql } from '@tsukimi/db';
import type { ClipLanguage, ClipLanguageSource, Platform } from '@tsukimi/db';
import { db } from '../db';
import type { ClipEntryInput } from './ingest';
import type { ClipQuotaBudget } from './quota';
import type { QuotaSnapshot } from '../quota';
import type { HostTokens } from '../link-reverse-mentions';
import type { YouTubeLinkSnapshot } from './ingest-memory';

export type ClipVideoInsert = typeof clipVideo.$inferInsert;
export type ClipTalent = { channelId: string; isPrimary: boolean };
export type ClipVideoUpdate = Pick<ClipVideoInsert, 'licenseNumber' | 'language' | 'durationSeconds' | 'isShort' | 'metadataLanguage' | 'audioLanguage' | 'detectedLanguage' | 'detectedLanguageSource' | 'languageConfidence' | 'languageClassifierVersion' | 'updatedAt'>;
export type ClipChannelUpdate = Partial<Pick<typeof clipChannel.$inferInsert, 'lastPolledAt' | 'uploadsPlaylistId' | 'licenseVerifiedAt' | 'language' | 'languageSource' | 'languageConfidence' | 'languageClassifierVersion' | 'lastUploadAt' | 'updatedAt' | 'avatarUrl' | 'displayName' | 'description'>>;
export interface ExistingClip {
  platformVideoId: string; detectedLanguage: ClipLanguage | null; detectedLanguageSource: ClipLanguageSource | null;
  languageConfidence: number | null; languageClassifierVersion: string | null; licenseNumber: string | null;
  durationSeconds: number | null; isShort: boolean;
}
export interface ClipIngestWriter {
  existing(clipChannelId: string, videoIds: readonly string[], signal?: AbortSignal): Promise<ExistingClip[]>;
  updateVideo(clipChannelId: string, videoId: string, values: ClipVideoUpdate, signal?: AbortSignal): Promise<void>;
  insertVideoWithTalents(values: ClipVideoInsert, talents: readonly ClipTalent[], signal?: AbortSignal): Promise<boolean>;
  updateChannel(id: string, values: ClipChannelUpdate, signal?: AbortSignal): Promise<void>;
  missingProfiles(limit: number, signal?: AbortSignal): Promise<Array<{ id: string; platformChannelId: string }>>;
}
/** Explicit injection only; quota/HTTP policy stays in the existing caller. */
export interface ClipIngestStore extends ClipIngestWriter {
  quotaSnapshot(): Promise<QuotaSnapshot>;
  createBudget(maxUnits?: number): ClipQuotaBudget;
  assertInput(entries: ReadonlyArray<ClipEntryInput>, requestedLimit?: number): void;
  findSource(platform: Platform, videoId: string, signal?: AbortSignal): Promise<{ id: string; channelId: string } | undefined>;
  approvedTalentIds(streamId: string, signal?: AbortSignal): Promise<string[]>;
  findYouTubeChannel(platformChannelId: string, signal?: AbortSignal): Promise<string | null>;
  aliases(signal?: AbortSignal): Promise<string[]>;
  rosterTokens(signal?: AbortSignal): Promise<HostTokens[]>;
  /**
   * Every YouTube link, as clip attribution reads them: one bounded read,
   * cached until `resetCaches()` or, with `maxAgeMs`, until it is that old.
   * Null when the set exceeds its bound; callers then look owners up per entry.
   */
  youtubeLinks(signal?: AbortSignal, options?: { maxAgeMs?: number }): Promise<YouTubeLinkSnapshot | null>;
  resetCaches(): void;
}

/** Deployed default, unchanged until the full database cutover is verified. */
export function createPostgresClipIngestWriter(): ClipIngestWriter {
  const dbi = db();
  return {
    async existing(clipChannelId, videoIds) {
      return dbi.select({
        platformVideoId: clipVideo.platformVideoId,
        detectedLanguage: clipVideo.detectedLanguage,
        detectedLanguageSource: clipVideo.detectedLanguageSource,
        languageConfidence: clipVideo.languageConfidence,
        languageClassifierVersion: clipVideo.languageClassifierVersion,
        licenseNumber: clipVideo.licenseNumber,
        durationSeconds: clipVideo.durationSeconds,
        isShort: clipVideo.isShort,
      }).from(clipVideo).where(and(eq(clipVideo.clipChannelId, clipChannelId), inArray(clipVideo.platformVideoId, videoIds)));
    },
    async updateVideo(clipChannelId, videoId, values) {
      await dbi.update(clipVideo).set(values).where(and(eq(clipVideo.clipChannelId, clipChannelId), eq(clipVideo.platformVideoId, videoId)));
    },
    async insertVideoWithTalents(values, talents) {
      return dbi.transaction(async tx => {
        const [inserted] = await tx.insert(clipVideo).values(values).onConflictDoNothing().returning({ id: clipVideo.id });
        if (!inserted) return false;
        if (talents.length) await tx.insert(clipVideoTalent).values(talents.map(t => ({ ...t, clipVideoId: inserted.id, publishedAt: values.publishedAt ?? null }))).onConflictDoNothing();
        return true;
      });
    },
    async updateChannel(id, values) { await dbi.update(clipChannel).set(values).where(eq(clipChannel.id, id)); },
    async missingProfiles(limit) { return dbi.select({ id: clipChannel.id, platformChannelId: clipChannel.platformChannelId }).from(clipChannel).where(sql`${clipChannel.avatarUrl} IS NULL`).limit(limit); },
  };
}
