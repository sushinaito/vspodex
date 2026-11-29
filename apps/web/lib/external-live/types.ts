import { z } from 'zod';

export const externalLiveSnapshotSchema = z.object({
  id: z.string().uuid(),
  platform: z.enum(['youtube', 'twitch']),
  /** Public provider account id; optional for older snapshots during rollout. */
  accountKey: z.string().max(256).optional(),
  displayName: z.string().max(512),
  platforms: z
    .array(z.enum(['youtube', 'twitch']))
    .min(1)
    .max(2),
  handle: z.string().max(256).nullable(),
  avatarUrl: z.string().max(2048).nullable(),
  channelUrl: z.string().max(2048).nullable(),
  state: z.enum(['checking', 'live', 'offline', 'unavailable']),
  checkedAt: z.string().nullable(),
  revision: z.string().regex(/^\d{1,20}$/),
  broadcast: z
    .object({
      id: z.string().uuid(),
      videoId: z.string().max(128),
      title: z.string().max(512),
      status: z.enum(['live', 'scheduled', 'ended']),
      thumbnailUrl: z.string().max(2048).nullable(),
      start: z.string().nullable(),
    })
    .nullable(),
});
export type ExternalLiveSnapshot = z.infer<typeof externalLiveSnapshotSchema>;
export const EXTERNAL_LIVE_POLL_MS = 30_000;
export const EXTERNAL_LIVE_MAX_RESPONSE_BYTES = 8192;

/**
 * What a validated `?reason=cup-start` hint did on the server (migration
 * 0117's request_external_live_cup_start): opened (granted, or a replay of
 * today's open window) | live | closed | none | ignored | invalid | disabled.
 * Absent for ordinary interest.
 */
export const EXTERNAL_LIVE_EARLY_OUTCOMES = ['opened', 'live', 'closed', 'none', 'ignored', 'invalid', 'disabled'] as const;
/** Admission responses are tiny and never stand in for a display snapshot. */
export const externalLiveInterestSchema = z.object({
  status: z.enum(['queued', 'deferred', 'unavailable']),
  retryAfterSeconds: z.number().int().min(30).max(1200),
  early: z.enum(EXTERNAL_LIVE_EARLY_OUTCOMES).optional(),
});
export type ExternalLiveInterest = z.infer<typeof externalLiveInterestSchema>;
/**
 * A client hint carried by the interest POST. The server bounds and validates
 * it from database state; the hint alone changes nothing.
 */
export type ExternalLiveInterestReason = { kind: 'cup-start' };
export const EXTERNAL_LIVE_INTEREST_MAX_BYTES = 256;
export const EXTERNAL_LIVE_INTEREST_HOURLY_LIMIT = 12;
