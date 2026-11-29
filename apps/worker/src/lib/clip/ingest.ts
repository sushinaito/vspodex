/**
 * Core clip ingest write path: poll one channel, upsert a list of uploads,
 * backfill channel profiles, and verify discovery candidates.
 *
 * ─── Freshness, and a correction ───────────────────────────────────────────
 *
 * Clip ingest originally argued that a 6-hourly poll was fine because "clips
 * appear ≥1h after a stream ends, so push latency buys nothing". That was a
 * category error: it conflated when a clip is CREATED with how fast we
 * INGEST it. The two ADD. A 6-hourly poll meant a viewer saw a clip ~4h after
 * the source stream on average and 7h+ at worst.
 *
 * The freshness path is now the 30-minute RSS sweep in `clip-rss.ts` +
 * `cli/sweep-clips.ts`, which runs inside the Render daemon and costs **zero
 * YouTube API units** — `/feeds/videos.xml` carries the full description, so
 * the licence parse and attribution both work straight off the feed.
 *
 * What remains here is the DEEP daily sweep (`cli/poll-clips.ts`): the feed
 * only exposes the 15 newest uploads, so a busy channel needs a 50-entry
 * `playlistItems` walk to avoid dropping clips, and the licence recheck +
 * orphan re-attribution ride along with it.
 *
 * Attribution is deterministic (see clip-license.ts): the description carries
 * the source stream's URL, so we parse the video id and join it straight
 * against `stream.platform_video_id`. Only when that misses — the clip
 * references a stream older than our archive — do we spend 1 unit resolving
 * the source video's channel.
 */
import type { ClipLanguage, ClipLanguageSource } from '@tsukimi/db';
import { youtubeAdapter, PlatformError, type YouTubeVideoDetail } from '@tsukimi/platform';
import { createPostgresClipIngestWriter, type ClipIngestStore } from './store';
import { log } from '../log';
import { parseClipDescription, assessClipChannel, extractLicenseNumber } from '../clip-license';
import { extractSourceSpan } from '../clip-source-span';
import {
  CLIP_LANGUAGE_CLASSIFIER_VERSION,
  clampConfidence,
  detectClipLanguageWithModel,
  resolveChannelLanguageUpdate,
  voteChannelLanguage,
  type DetectLanguageResult,
} from '../clip-language';
import { predictClipLanguage } from '../clip-language-model';
import { classifyShort } from '../clip-shorts';
import { ClipQuotaDeferred, createClipQuotaBudget, type ClipQuotaBudget } from './quota';
import { attributeClip, loadTalentAliases, matchRosterInTitle, recheckCachedOwner } from './talent';
import type { ClipMemoryContext } from './ingest-memory';

/**
 * One upload, normalised across the three ingest sources. `isShortLink` is
 * only set by the RSS path, where the alternate link reveals a Short without
 * costing a duration lookup.
 */
export interface ClipEntryInput {
  videoId: string;
  title: string;
  description: string | null;
  thumbnailUrl: string | null;
  publishedAt: string | null;
  isShortLink?: boolean;
}

/** Uploads walked per channel per poll. 50 = one quota unit. */
const UPLOADS_PER_POLL = 50;

interface IngestClipChannelResult {
  clipChannelId: string;
  scanned: number;
  inserted: number;
  updated: number;
  unresolved: number;
  /** Entries rejected for carrying no source-stream link. See requireSourceLink. */
  skippedNoSource: number;
  /** Entries whose source stream is not a roster member's. See requireRosterSource. */
  skippedNotRoster: number;
  /** Non-roster-source entries kept because the TITLE names a member. */
  keptByTitle: number;
  licenseSeen: boolean;
  /** Feed presence alone must not settle a push awaiting an API attribution. */
  deferredVideoIds: string[];
  /**
   * Re-running this pass would make the same reads and decisions and write
   * nothing: it finished with no clip write attempted, no deferral, no failed
   * source lookup, and enrichment completed for every enrichment candidate
   * (not skipped, no batch cut short by a quota deferral). Only then may the
   * clip memory record it. An unstored entry is a candidate on every pass, so
   * with no write attempted each one was definitively rejected, and the
   * memory key holds every input that decided it. A pass that confirmed a
   * cached source owner decided on the current links, not on the snapshot
   * revision in its key, so it does not settle either.
   */
  settled: boolean;
  /** A Twitch source missed the stream table; a settled record of it lives 2 h. */
  twitchMiss: boolean;
  /** YouTube returned no item for a source (it may become available); a settled record of it lives 2 h. */
  noItem: boolean;
  /** Source lookups answered from a remembered "not on roster" verdict. */
  verdictHits: number;
  /**
   * The earliest expiry of a remembered verdict this pass used or recorded. A
   * settled record of the pass must not outlive it. Null when it used none.
   */
  verdictsExpireAt: number | null;
}

/**
 * Poll one approved clip channel and upsert everything new.
 *
 * Quota: 1 unit for the uploads page, plus 1 per 50 previously-unseen videos,
 * plus at most 1 per unresolved source lookup.
 */
export async function ingestClipChannel(
  row: {
    id: string;
    platformChannelId: string;
    uploadsPlaylistId: string | null;
    language: ClipLanguage | null;
    languageSource: ClipLanguageSource | null;
  },
  options: {
    signal?: AbortSignal;
    maxVideos?: number;
    budget?: ClipQuotaBudget;
    store?: ClipIngestStore;
  } = {},
): Promise<IngestClipChannelResult> {
  options.signal?.throwIfAborted();
  const writer = options.store ?? createPostgresClipIngestWriter();
  const signal = options.signal;
  const budget = options.budget ?? options.store?.createBudget() ?? createClipQuotaBudget();
  const result: IngestClipChannelResult = {
    clipChannelId: row.id,
    scanned: 0,
    inserted: 0,
    updated: 0,
    unresolved: 0,
    skippedNoSource: 0,
    skippedNotRoster: 0,
    keptByTitle: 0,
    licenseSeen: false,
    deferredVideoIds: [],
    settled: false,
    twitchMiss: false,
    noItem: false,
    verdictHits: 0,
    verdictsExpireAt: null,
  };

  const uploadsPlaylistId =
    row.uploadsPlaylistId ?? (await resolveUploadsPlaylistId(row.platformChannelId, signal));
  if (!uploadsPlaylistId) {
    log.warn('clip-ingest: no uploads playlist', { clipChannelId: row.id });
    return result;
  }

  options.store?.assertInput([], options.maxVideos ?? UPLOADS_PER_POLL);
  const uploads = await youtubeAdapter.fetchUploads(uploadsPlaylistId, {
    maxVideos: options.maxVideos ?? UPLOADS_PER_POLL,
    signal,
    beforeRequest: budget.beforeRequest,
  });
  if (uploads.length === 0) {
    await writer.updateChannel(row.id, { lastPolledAt: new Date(), uploadsPlaylistId }, signal);
    return result;
  }

  const ingested = await ingestClipEntries(row, uploads, { signal, budget, store: options.store });
  if (ingested.deferredVideoIds.length === 0) {
    await writer.updateChannel(row.id, { lastPolledAt: new Date(), uploadsPlaylistId }, signal);
  }
  return ingested;
}

/**
 * The shared half of clip ingest: take a list of upload entries from ANY
 * source and do the licence parse, attribution, language classification and
 * upsert.
 *
 * Three callers feed this:
 *   - the 30-minute RSS sweep (0 quota — `clip-rss.ts`),
 *   - the WebSub push callback (1 entry at a time),
 *   - the daily deep `playlistItems` sweep (`ingestClipChannel` above).
 *
 * Keeping one implementation matters because the licence/attribution rules
 * are the correctness core of the feature; three copies would drift.
 */
export async function ingestClipEntries(
  row: {
    id: string;
    platformChannelId: string;
    uploadsPlaylistId: string | null;
    language: ClipLanguage | null;
    languageSource: ClipLanguageSource | null;
  },
  entries: ReadonlyArray<ClipEntryInput>,
  options: {
    signal?: AbortSignal;
    skipEnrichment?: boolean;
    /** Reuse a push fallback's full videos.list response instead of fetching twice. */
    videoDetails?: ReadonlyMap<string, YouTubeVideoDetail>;
    budget?: ClipQuotaBudget;
    store?: ClipIngestStore;
    /** RSS sweep and push drain only: remembered verdicts and the link snapshot. */
    memory?: ClipMemoryContext;
    /**
     * Reject uploads whose description carries no source-stream link.
     * Default TRUE.
     *
     * A clip we cannot tie back to a stream is the one thing this feature has
     * no answer for: it can't fill the watch-page panel, can't appear under a
     * talent, and can't join its siblings in the "other clips of this stream"
     * rail. It is also the shape a reupload or a mislabelled video takes. The
     * licence gate proves a channel is allowed to clip; this proves an
     * individual upload actually IS one.
     *
     * Note the bar is the LINK, not a resolved stream row — a clip pointing at
     * a broadcast older than our archive is properly attributed, we just don't
     * hold the stream yet, and `reattributeOrphanClips` joins it up later.
     */
    requireSourceLink?: boolean;
    /**
     * Reject uploads whose source stream is not a ROSTER member's broadcast.
     * Default TRUE.
     *
     * `requireSourceLink` only proves a link exists — not where it points. A
     * licensed VSpo clipper also clips Nijisanji, Hololive and non-affiliated
     * streamers, and those uploads carry a perfectly valid source link to
     * someone else's stream. They have no place on a VSpo aggregator: they
     * cannot appear under any talent, and on a collab they would attribute the
     * broadcast to the wrong person entirely.
     *
     * Note this correctly keeps a collab clip cut from a VSpo member's own
     * POV, and correctly drops the same moment cut from the guest's POV —
     * which is the distinction `source_channel_id` exists to make.
     *
     * Conservative on ambiguity: if the source video is deleted so its channel
     * can no longer be resolved, we cannot prove it was a member's stream and
     * the upload is dropped — UNLESS the title names a member (below).
     */
    requireRosterSource?: boolean;
  } = {},
): Promise<IngestClipChannelResult> {
  options.signal?.throwIfAborted();
  const writer = options.store ?? createPostgresClipIngestWriter();
  const signal = options.signal;
  const budget = options.budget ?? options.store?.createBudget() ?? createClipQuotaBudget();
  const result: IngestClipChannelResult = {
    clipChannelId: row.id,
    scanned: entries.length,
    inserted: 0,
    updated: 0,
    unresolved: 0,
    skippedNoSource: 0,
    skippedNotRoster: 0,
    keptByTitle: 0,
    licenseSeen: false,
    deferredVideoIds: [],
    settled: false,
    twitchMiss: false,
    noItem: false,
    verdictHits: 0,
    verdictsExpireAt: null,
  };
  options.store?.assertInput(entries);
  if (entries.length === 0) return { ...result, settled: true };
  const uploads = entries;
  const attributionContext = options.memory && {
    links: options.memory.links.map,
    memory: options.memory.memory,
    linkRevision: options.memory.links.revision,
  };
  let writeAttempts = 0;
  let indeterminate = false;
  let ownerConfirmed = false;

  // Which of these do we already have? Current-version evidence is reused,
  // while stale or missing evidence gets one enrichment pass. That makes a
  // classifier-version bump a bounded backfill instead of a permanent quota
  // increase on every poll.
  const existingRows = await writer.existing(row.id, uploads.map(u => u.videoId), signal);
  const existingById = new Map(
    existingRows.map((existing) => [existing.platformVideoId, existing] as const),
  );
  const seenIds = new Set(existingById.keys());

  const enrichmentIds = uploads
    .filter((upload) => {
      if (options.videoDetails?.has(upload.videoId)) return false;
      const existing = existingById.get(upload.videoId);
      return !existing || existing.languageClassifierVersion !== CLIP_LANGUAGE_CLASSIFIER_VERSION;
    })
    .map((upload) => upload.videoId);

  // Enrich new videos and stale classifier evidence — we need duration
  // (Shorts) and metadata/audio language signals, neither of which
  // playlistItems carries. Current-version rows stay quota-free.
  // `skipEnrichment` is the quota-exhausted path: we still ingest (the feed
  // already gave us title, description and the licence), we just lose exact
  // duration and YouTube language metadata. The RSS /shorts/ link covers Shorts,
  // and the language cascade falls back to markers + script.
  const details = new Map<string, YouTubeVideoDetail>(options.videoDetails);
  // A pass settles only with every candidate's videos.list answer in hand: a
  // skipped or quota-cut enrichment can decide differently once it completes.
  let enrichmentComplete = enrichmentIds.length === 0;
  if (!options.skipEnrichment) {
    enrichmentComplete = true;
    for (let i = 0; i < enrichmentIds.length; i += 50) {
      try {
        const batch = await youtubeAdapter.fetchVideosByIds(enrichmentIds.slice(i, i + 50), {
          signal,
          beforeRequest: budget.beforeRequest,
        });
        for (const [id, detail] of batch) details.set(id, detail);
      } catch (err) {
        if (!(err instanceof ClipQuotaDeferred)) throw err;
        enrichmentComplete = false;
        break; // RSS/local attribution still works without optional metadata.
      }
    }
  }

  const aliases = await loadTalentAliases(options.store, signal);
  const languageSamples: DetectLanguageResult[] = [];

  for (const upload of uploads) {
    const detail = details.get(upload.videoId);
    const existing = existingById.get(upload.videoId);
    // playlistItems descriptions can be truncated in odd cases; prefer the
    // videos.list copy whenever we fetched one.
    const description = detail?.description ?? upload.description;
    const parsed = parseClipDescription(description);
    if (parsed.licenseNumber) result.licenseSeen = true;

    const storedLanguage =
      existing?.languageClassifierVersion === CLIP_LANGUAGE_CLASSIFIER_VERSION &&
        existing.detectedLanguageSource &&
        existing.languageConfidence !== null
        ? {
          language: existing.detectedLanguage,
          source: existing.detectedLanguageSource,
          confidence: existing.languageConfidence,
        }
        : null;
    const language: DetectLanguageResult =
      !detail && storedLanguage
        ? storedLanguage
        : await detectClipLanguageWithModel(
          {
            title: detail?.title ?? upload.title,
            description,
            defaultLanguage: detail?.defaultLanguage ?? null,
            defaultAudioLanguage: detail?.defaultAudioLanguage ?? null,
            aliases,
          },
          predictClipLanguage,
        );

    if (seenIds.has(upload.videoId)) {
      languageSamples.push(language);
      // A legacy language value never causes an UPDATE on its own. Public
      // readers ignore it, and clearing all 12k+ values through this hot path
      // would recreate the dead-tuple churn this guard exists to prevent.
      if (!detail && existing && existing.licenseNumber === parsed.licenseNumber) {
        continue;
      }
      // Already stored. Refresh classifier evidence only after enrichment;
      // otherwise preserve stronger metadata from the prior classified pass.
      writeAttempts += 1;
      await writer.updateVideo(row.id, upload.videoId, {
        licenseNumber: parsed.licenseNumber,
        // Per-video language used to override the channel in public reads.
        // It is now audit-only via detected_*, so clear the legacy value
        // only when another real change already requires this UPDATE.
        language: null,
        ...(detail
          ? {
            durationSeconds: detail.durationSeconds ?? existing?.durationSeconds ?? null,
            isShort:
              classifyShort({
                isShortLink: upload.isShortLink ?? null,
                aspectRatio: detail.aspectRatio,
                durationSeconds: detail.durationSeconds,
              }) ??
              existing?.isShort ??
              false,
            metadataLanguage: detail.defaultLanguage,
            audioLanguage: detail.defaultAudioLanguage,
            detectedLanguage: language.language,
            detectedLanguageSource: language.source,
            // Clamped at the write as well as at the model: the column
            // carries a [0, 1] CHECK and one out-of-range value fails
            // the whole statement. See clampConfidence.
            languageConfidence: clampConfidence(language.confidence),
            languageClassifierVersion: CLIP_LANGUAGE_CLASSIFIER_VERSION,
          }
          : {}),
        updatedAt: new Date(),
      }, signal);
      result.updated += 1;
      continue;
    }

    // Gate BEFORE spending anything on attribution.
    if ((options.requireSourceLink ?? true) && !parsed.sourceVideoId) {
      result.skippedNoSource += 1;
      continue;
    }

    let attribution = await attributeClip(
      parsed.sourceVideoId, signal, budget, parsed.sourcePlatform ?? 'youtube', options.store, attributionContext,
    );
    if (attribution.verdict === 'remembered') result.verdictHits += 1;
    if (attribution.verdictExpiresAt !== undefined) {
      result.verdictsExpireAt = Math.min(result.verdictsExpireAt ?? Infinity, attribution.verdictExpiresAt);
    }
    if (attribution.verdict === 'indeterminate') indeterminate = true;
    if (attribution.verdict === 'twitch-miss') result.twitchMiss = true;
    if (attribution.verdict === 'no-item') result.noItem = true;
    if (attribution.deferredQuota) {
      result.deferredVideoIds.push(upload.videoId);
      continue;
    }

    // The source resolved to nobody on the roster — a clip of some other
    // group's stream. Licensed, but not ours...
    const requireRoster = options.requireRosterSource ?? true;
    // ...unless the TITLE names a member. A clip cut from Kamito's POV that
    // features 花芽なずな is still about a member, and the clipper says so
    // in the title. This recovers the collab-from-the-guest's-POV case that
    // a pure source-stream rule throws away.
    //
    // TITLE ONLY, deliberately. Descriptions carry roster footers — a
    // clipper listing every member they cover would match everyone, which
    // is the exact failure `hasRosterFooterPattern` exists to catch
    // elsewhere in this codebase.
    const matchTitle = () => matchRosterInTitle(detail?.title ?? upload.title, options.store, signal);
    let titled = requireRoster && !attribution.channelId ? await matchTitle() : null;
    // Unless the title rule rejects it, this upload is stored now. If its source
    // owner was answered from the clip memory (a remembered verdict, or the link
    // snapshot, linked or not), the link may have been made, removed or changed
    // since: one owner lookup, and the decision below rests on its answer, as on
    // the memory-off path. A rejected upload is decided again on a later pass,
    // so it costs no lookup.
    if (titled?.length !== 0 && attribution.unconfirmedOwner) {
      attribution = await recheckCachedOwner(parsed.sourceVideoId!, attribution, {
        store: options.store, signal, context: attributionContext,
      });
      ownerConfirmed = true;
      // A link removed since leaves the title rule to decide, as with the memory off.
      if (requireRoster && !attribution.channelId) titled ??= await matchTitle();
    }
    if (!attribution.streamId && !attribution.channelId) result.unresolved += 1;

    if (titled && !attribution.channelId) {
      if (titled.length === 0) {
        result.skippedNotRoster += 1;
        continue;
      }
      attribution.talentIds = titled.map((channelId, i) => ({
        channelId,
        // No source stream of ours, so nobody is the "host" — flag the first
        // named member as primary purely for ordering.
        isPrimary: i === 0,
      }));
      result.keptByTitle += 1;
    }

    // Only accepted clips influence the channel prior. A licensed channel may
    // also upload unrelated videos, and those must not change its clip tabs.
    languageSamples.push(language);

    const durationSeconds = detail?.durationSeconds ?? null;
    const publishedAtRaw = detail?.publishedAt ?? upload.publishedAt;
    const publishedAt = publishedAtRaw ? new Date(publishedAtRaw) : null;

    // Zero-quota: which minutes of the source the clipper says they cut.
    // Description and duration are already in hand; a miss stores NULLs and
    // the manual caption-align tooling can fill them later.
    const span = extractSourceSpan(description, parsed.sourceVideoId, durationSeconds);

    writeAttempts += 1;
    const committed = await writer.insertVideoWithTalents({
      clipChannelId: row.id,
      platform: 'youtube',
      platformVideoId: upload.videoId,
      title: detail?.title ?? upload.title,
      description,
      thumbnailUrl: detail?.thumbnailUrl ?? upload.thumbnailUrl,
      durationSeconds,
      // Vertical-aspect classification, NOT a duration threshold — see
      // clip-shorts.ts. `?? false` only bites when no signal exists at all
      // (quota-exhausted ingest with no RSS link), and the daily deep sweep
      // corrects those once enrichment runs.
      isShort:
        classifyShort({
          isShortLink: upload.isShortLink ?? null,
          aspectRatio: detail?.aspectRatio ?? null,
          durationSeconds,
        }) ?? false,
      publishedAt,
      // NB: view_count / view_count_updated_at are deliberately NOT written.
      // The refresh job that kept them honest is gone (it bought a caption
      // for ~770 quota units a day), and an ingest-time seed is the worst of
      // both: a clip enriched minutes after upload has almost no views, so
      // the column would read authoritative and be wrong by orders of
      // magnitude. Left frozen at their last refreshed values rather than
      // dropped, so the feature is recoverable.
      // The channel vote is the sole viewer-facing language. Keep this
      // legacy effective field NULL; detected_* retains the individual
      // prediction for voting and audit/debugging.
      language: null,
      metadataLanguage: detail?.defaultLanguage ?? null,
      audioLanguage: detail?.defaultAudioLanguage ?? null,
      detectedLanguage: language.language,
      detectedLanguageSource: language.source,
      languageConfidence: clampConfidence(language.confidence),
      // A quota-exhausted RSS-only insert is intentionally left unversioned
      // so the next enriched poll retries the full metadata-backed pass.
      languageClassifierVersion: detail ? CLIP_LANGUAGE_CLASSIFIER_VERSION : null,
      sourceStreamId: attribution.streamId,
      sourcePlatformVideoId: parsed.sourceVideoId,
      sourcePlatform: parsed.sourcePlatform ?? 'youtube',
      sourceChannelId: attribution.channelId,
      licenseNumber: parsed.licenseNumber,
      attributionMethod: parsed.sourceVideoId ? 'description-link' : 'unresolved',
      sourceStartSeconds: span?.startSeconds ?? null,
      sourceEndSeconds: span?.endSeconds ?? null,
      spanMethod: span?.method ?? null,
      spanConfidence: span?.confidence ?? null,
      status: 'visible',
    }, attribution.talentIds, signal);
    if (committed) result.inserted += 1;
  }

  // Channel-level language vote — the value the UI actually filters on.
  const vote = voteChannelLanguage(languageSamples);
  const languageUpdate = resolveChannelLanguageUpdate(
    row.language,
    row.languageSource,
    vote,
  );
  const now = new Date();
  await writer.updateChannel(row.id, {
    ...(result.licenseSeen ? { licenseVerifiedAt: now } : {}),
    // Automatic verdicts are recomputable; manual choices are locked.
    ...(languageUpdate
      ? {
        language: languageUpdate.language,
        languageSource: languageUpdate.source,
        // clip_channel carries the same [0, 1] CHECK as clip_video.
        languageConfidence: clampConfidence(languageUpdate.confidence),
        languageClassifierVersion: CLIP_LANGUAGE_CLASSIFIER_VERSION,
      }
      : {}),
    lastUploadAt: uploads[0]?.publishedAt ? new Date(uploads[0].publishedAt) : undefined,
    updatedAt: now,
  }, signal);

  result.settled = writeAttempts === 0 && result.deferredVideoIds.length === 0
    && enrichmentComplete && !indeterminate && !ownerConfirmed;
  return result;
}

async function resolveUploadsPlaylistId(
  platformChannelId: string,
  signal?: AbortSignal,
): Promise<string | null> {
  // YouTube's uploads playlist id is the channel id with the second character
  // switched from C to U. Documented and stable, and it saves a channels.list
  // unit per channel — worth the special case given the poll runs 4×/day.
  if (/^UC[\w-]{22}$/.test(platformChannelId)) {
    return `UU${platformChannelId.slice(2)}`;
  }
  log.warn('clip-ingest: unexpected channel id shape', { platformChannelId, signalled: !!signal });
  return null;
}

/**
 * Fill in channel-level profile fields (avatar, canonical title, description)
 * for clip channels that lack them.
 *
 * Discovery only learns a channel's title from a truncated search snippet and
 * never sees its avatar, so without this every clip channel page renders a
 * letter placeholder. `channels.list` takes 50 ids per unit, so refreshing the
 * whole roster costs ~4 units.
 */
export async function backfillClipChannelProfiles(
  options: {
    signal?: AbortSignal;
    limit?: number;
    budget?: ClipQuotaBudget;
    store?: ClipIngestStore;
  } = {},
): Promise<number> {
  options.signal?.throwIfAborted();
  const writer = options.store ?? createPostgresClipIngestWriter();
  const rows = await writer.missingProfiles(options.limit ?? 200, options.signal);
  if (rows.length === 0) return 0;

  const profiles = await youtubeAdapter.fetchChannelProfiles(
    rows.map((r) => r.platformChannelId),
    {
      signal: options.signal,
      beforeRequest: (options.budget ?? options.store?.createBudget() ?? createClipQuotaBudget()).beforeRequest,
    },
  );

  let updated = 0;
  for (const row of rows) {
    const profile = profiles.get(row.platformChannelId);
    if (!profile) continue;
    await writer.updateChannel(row.id, {
      avatarUrl: profile.avatarUrl,
      // The search snippet's title is authoritative-ish but truncated;
      // channels.list gives the canonical one.
      displayName: profile.title ?? undefined,
      description: profile.description ?? undefined,
      uploadsPlaylistId: profile.uploadsPlaylistId ?? undefined,
      updatedAt: new Date(),
    }, options.signal);
    updated += 1;
  }
  return updated;
}

/**
 * Verify a candidate channel looks like a licensed clipper, for the discovery
 * sweep and the review queue. Costs 1 unit (one uploads page).
 */
export async function verifyCandidateChannel(
  platformChannelId: string,
  options: {
    signal?: AbortSignal;
    sampleSize?: number;
    budget?: ClipQuotaBudget;
  } = {},
): Promise<{
  licensed: boolean;
  licensedCount: number;
  sampleCount: number;
  licenseNumber: string | null;
  agency: string | null;
  uploadsPlaylistId: string | null;
}> {
  const uploadsPlaylistId = await resolveUploadsPlaylistId(platformChannelId, options.signal);
  const empty = {
    licensed: false,
    licensedCount: 0,
    sampleCount: 0,
    licenseNumber: null,
    agency: null,
    uploadsPlaylistId,
  };
  if (!uploadsPlaylistId) return empty;
  const budget = options.budget ?? createClipQuotaBudget();

  try {
    const uploads = await youtubeAdapter.fetchUploads(uploadsPlaylistId, {
      maxVideos: options.sampleSize ?? 10,
      signal: options.signal,
      beforeRequest: budget.beforeRequest,
    });
    const assessment = assessClipChannel(uploads.map((u) => u.description));
    if (assessment.licensed) return { ...assessment, uploadsPlaylistId };

    // Fallback: many clippers put the 許諾番号 in the CHANNEL description
    // rather than repeating it on every upload. Without this, a channel with
    // few uploads — or one that only labels some of them — fails the
    // per-video ratio despite being plainly licensed. Costs 1 unit, and only
    // on candidates the cheap check already rejected.
    const profiles = await youtubeAdapter.fetchChannelProfiles([platformChannelId], {
      signal: options.signal,
      beforeRequest: budget.beforeRequest,
    });
    const channelDescription = profiles.get(platformChannelId)?.description ?? null;
    const channelLicense = extractLicenseNumber(channelDescription);
    if (channelLicense.licenseNumber) {
      // Still require that the uploads look like clips (a source link), so a
      // channel that merely quotes a licence number doesn't sail through.
      const withSource = uploads.filter(
        (u) => parseClipDescription(u.description).sourceVideoId !== null,
      ).length;
      if (withSource > 0) {
        return {
          licensed: true,
          licensedCount: withSource,
          sampleCount: uploads.length,
          licenseNumber: channelLicense.licenseNumber,
          agency: channelLicense.agency,
          uploadsPlaylistId,
        };
      }
    }
    return { ...assessment, uploadsPlaylistId };
  } catch (err) {
    if (
      err instanceof ClipQuotaDeferred ||
      (err instanceof PlatformError && err.code === 'quota_exceeded')
    )
      throw err;
    log.warn('clip-ingest: candidate verify failed', {
      platformChannelId,
      error: err instanceof Error ? err.message : String(err),
    });
    return empty;
  }
}
