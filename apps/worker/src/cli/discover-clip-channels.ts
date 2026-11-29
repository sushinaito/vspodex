/**
 * Find licensed 切り抜き channels and queue them for admin review.
 *
 * This is the one place in the codebase that calls `search.list`, and the one
 * expensive call in the clips feature: **100 units per page of 50 results**.
 * It exists because there is no cheaper API path — `relatedToVideoId` was
 * removed in 2023, so "videos that clip talent X" cannot be answered by
 * playlistItems or videos.list.
 *
 * The 許諾番号 in a clip description lets us *verify* a channel, but not
 * *discover* one: reading a description requires already knowing the video.
 * Hence a bounded sweep; once a channel is approved the free RSS sweep keeps
 * it fresh and this only re-runs monthly to catch new clippers.
 *
 * ─── What changed, and why ─────────────────────────────────────────────────
 *
 * The first version ran ONE Japanese template per talent with `order=date`.
 * That samples "whoever posted most recently in Japanese" — it cannot reach a
 * zh/en/ko clipper at all (they never write 切り抜き), and it ranks a one-off
 * video from a non-clip channel as highly as a dedicated clipper. This
 * version:
 *
 *   1. runs group-level templates in ja / zh-Hant / zh-Hans / en / ko
 *      (see clip-discovery-queries.ts) with `order=relevance`,
 *   2. adds a licence-string query, which is the only language-INVARIANT
 *      signal available — every licensed clipper pastes the same string,
 *   3. mines descriptions we ALREADY store for sibling channel links, at zero
 *      quota, before spending anything on search.
 *
 * Cost control is explicit rather than implied:
 *   - `--max-units` is a hard ceiling checked before every search call.
 *   - `--dry-run` reports candidates without writing or verifying.
 *   - The job refuses to start unless the shared quota throttle is 'normal'.
 *
 * Typical monthly run: 11 group templates × 1 page = 1,100 units, plus 1 unit
 * per candidate verified. Against a 60k ceiling and a ~1.7k quiet-day
 * baseline, that is affordable every month with room to spare.
 *
 * Usage:
 *   tsukimi-worker discover-clip-channels [--dry-run] [--max-units N]
 *                                         [--pages N] [--query "..."]
 *                                         [--language ja|zh|en|ko] [--no-mine]
 */
import { clipChannel, sql } from '@tsukimi/db';
import { youtubeAdapter, PlatformError, YT_OP_COST } from '@tsukimi/platform';
import { db } from '../lib/db';
import { log } from '../lib/log';
import { getQuotaSnapshot } from '../lib/quota';
import { ClipQuotaDeferred, createClipQuotaBudget } from '../lib/clip/quota';
import { verifyCandidateChannel } from '../lib/clip/ingest';
import { GROUP_TEMPLATES, LICENSE_TEMPLATE } from '../lib/clip-discovery-queries';
import { assertClipDiscoveryStore, type ClipDiscoveryStore } from '../lib/commands/clip-discovery-store';

/** Marks a failed native database call inside the verify loop. The loop's
 * catch treats every other error as "this candidate failed, try the next";
 * an uncertain database outcome must instead stop the run before another
 * provider request is made. */
class DiscoveryStoreFailure extends Error {
  constructor(readonly failure: unknown) {
    super('discover-clip-channels: native store failure');
  }
}

const SEARCH_UNIT_COST = YT_OP_COST['search.list'];

interface Args {
  dryRun: boolean;
  maxUnits: number;
  pages: number;
  query: string | null;
  /** Restrict to one language's templates (debugging / targeted top-ups). */
  language: string | null;
  /** Skip the free description-mining pass. */
  noMine: boolean;
}

function parseArgs(argv: string[]): Args {
  const readNumber = (flag: string, fallback: number) => {
    const i = argv.indexOf(flag);
    if (i === -1) return fallback;
    const n = parseInt(argv[i + 1] ?? '', 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const qi = argv.indexOf('--query');
  const li = argv.indexOf('--language');
  return {
    dryRun: argv.includes('--dry-run'),
    maxUnits: readNumber('--max-units', 4_000),
    pages: readNumber('--pages', 1),
    query: qi === -1 ? null : (argv[qi + 1] ?? null),
    language: li === -1 ? null : (argv[li + 1] ?? null),
    noMine: argv.includes('--no-mine'),
  };
}

/**
 * Zero-quota discovery: clip channels cross-link heavily ("英語版はこちら",
 * "中文頻道", a clipper's second account), and we already store every
 * description we have ingested. Mining them costs nothing and compounds as
 * the corpus grows, so it runs BEFORE any paid search.
 */
async function mineDescriptionsForChannels(): Promise<Set<string>> {
  const dbi = db();
  const rows = await dbi.execute<{ description: string | null }>(
    sql`SELECT description FROM clip_video
        WHERE description IS NOT NULL
        ORDER BY published_at DESC NULLS LAST
        LIMIT 5000`,
  );
  const found = new Set<string>();
  const channelRe = /youtube\.com\/channel\/(UC[\w-]{22})/g;
  for (const row of rows) {
    if (!row.description) continue;
    channelRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = channelRe.exec(row.description)) !== null) {
      if (m[1]) found.add(m[1]);
    }
  }
  return found;
}

/**
 * `store` selects the native (D1) path and is supplied only by the native
 * worker runtime. Without it the PostgreSQL queries run exactly as before.
 * The sweep itself — query plan, unit ceiling, provider calls, logging — is
 * the same code on both paths; only the four database touches differ.
 */
export async function runDiscoverClipChannels({ signal, store }: { signal: AbortSignal; store?: ClipDiscoveryStore }) {
  const args = parseArgs(process.argv.slice(3));
  if (store) assertClipDiscoveryStore(store);
  const dbi = store ? undefined : db();

  const quota = await (store ? store.quotaSnapshot() : getQuotaSnapshot());
  const budget = store ? store.createBudget() : createClipQuotaBudget();
  if (quota.mode !== 'normal') {
    log.warn('discover-clip-channels: refusing to start, quota throttle engaged', {
      mode: quota.mode,
      unitsUsed: quota.unitsUsed,
      limit: quota.limit,
    });
    return;
  }

  // Build the query plan. Group-level templates across all five languages;
  // a single --query overrides everything for debugging.
  interface PlannedQuery {
    query: string;
    language: string;
    relevanceLanguage: string;
    order: 'relevance' | 'viewCount';
  }
  let plan: PlannedQuery[];
  if (args.query) {
    plan = [
      { query: args.query, language: 'manual', relevanceLanguage: 'ja', order: 'relevance' },
    ];
  } else {
    plan = GROUP_TEMPLATES.filter((t) => !args.language || t.language === args.language).map(
      (t) => ({
        query: t.query,
        language: t.language,
        relevanceLanguage: t.relevanceLanguage,
        order: t.order ?? 'relevance',
      }),
    );
    // The licence string is the only language-invariant query we have: every
    // licensed clipper, in any language, pastes it verbatim.
    plan.push({
      query: LICENSE_TEMPLATE,
      language: 'license',
      relevanceLanguage: 'ja',
      order: 'relevance',
    });
  }

  const budgetedPages = Math.floor(args.maxUnits / SEARCH_UNIT_COST);
  const plannedPages = plan.length * args.pages;
  if (plannedPages > budgetedPages) {
    // Never silently truncate — say what will get dropped.
    log.warn('discover-clip-channels: budget below plan, will stop early', {
      plannedPages,
      plannedUnits: plannedPages * SEARCH_UNIT_COST,
      budgetedPages,
      maxUnits: args.maxUnits,
    });
  }

  log.info('discover-clip-channels: starting', {
    queries: plan.length,
    languages: [...new Set(plan.map((p) => p.language))],
    pagesPerQuery: args.pages,
    maxUnits: args.maxUnits,
    dryRun: args.dryRun,
  });

  const candidates = new Map<string, { title: string | null; hits: number; via: string }>();
  let unitsSpent = 0;

  // Free pass first — never spend search units on channels the corpus already
  // points at.
  if (!args.noMine) {
    // Native: the link extraction runs in SQL and returns ids only, in the
    // order this loop would have met them.
    const mined = store ? await store.minedChannelIds(signal) : await mineDescriptionsForChannels();
    for (const id of mined) {
      candidates.set(id, { title: null, hits: 1, via: 'description-link' });
    }
    log.info('discover-clip-channels: mined descriptions', { candidates: mined.size, units: 0 });
  }

  for (const planned of plan) {
    if (signal.aborted) break;
    if (unitsSpent + SEARCH_UNIT_COST * args.pages > args.maxUnits) {
      log.warn('discover-clip-channels: unit budget reached, stopping sweep', {
        unitsSpent,
        maxUnits: args.maxUnits,
        remainingQueries: plan.length - plan.indexOf(planned),
      });
      break;
    }
    try {
      const hits = await youtubeAdapter.searchVideos(planned.query, {
        maxPages: args.pages,
        order: planned.order,
        relevanceLanguage: planned.relevanceLanguage,
        signal,
        beforeRequest: budget.beforeRequest,
      });
      unitsSpent += SEARCH_UNIT_COST * args.pages;
      log.info('discover-clip-channels: query done', {
        query: planned.query,
        language: planned.language,
        order: planned.order,
        hits: hits.length,
        unitsSpent,
      });
      for (const hit of hits) {
        const existing = candidates.get(hit.channelId);
        candidates.set(hit.channelId, {
          title: existing?.title ?? hit.channelTitle,
          hits: (existing?.hits ?? 0) + 1,
          via: existing?.via ?? 'search',
        });
      }
    } catch (err) {
      if (
        err instanceof ClipQuotaDeferred ||
        (err instanceof PlatformError && err.code === 'quota_exceeded')
      ) {
        log.warn('discover-clip-channels: quota exhausted, stopping');
        break;
      }
      log.error('discover-clip-channels: search failed', err, { query: planned.query });
    }
  }

  // Drop the talents' own channels and anything already in the queue.
  let fresh: Array<[string, { title: string | null; hits: number; via: string }]>;
  if (store) {
    // Native: ask only about the candidates instead of loading both lists.
    const known = await store.knownChannelIds([...candidates.keys()], signal);
    fresh = [...candidates.entries()].filter(([id]) => !known.has(id));
  } else {
    const rosterRows = await dbi!.execute<{ platform_channel_id: string }>(
      sql`SELECT platform_channel_id FROM channel_platform_link WHERE platform = 'youtube'`,
    );
    const rosterIds = new Set(rosterRows.map((r) => r.platform_channel_id));
    const knownRows = await dbi!
      .select({ platformChannelId: clipChannel.platformChannelId })
      .from(clipChannel);
    const knownIds = new Set(knownRows.map((r) => r.platformChannelId));

    fresh = [...candidates.entries()].filter(
      ([id]) => !rosterIds.has(id) && !knownIds.has(id),
    );
  }

  log.info('discover-clip-channels: search complete', {
    unitsSpent,
    distinctChannels: candidates.size,
    freshCandidates: fresh.length,
    alreadyKnown: candidates.size - fresh.length,
  });

  if (args.dryRun) {
    for (const [id, meta] of fresh) {
      log.info('discover-clip-channels: candidate (dry-run)', {
        platformChannelId: id,
        title: meta.title,
        hits: meta.hits,
      });
    }
    return;
  }

  // Verify each candidate — 1 unit for one uploads page. Only channels whose
  // recent uploads actually carry a 許諾番号 + source link enter the review
  // queue; everything else is noise an admin shouldn't wade through.
  let queued = 0;
  let rejected = 0;
  for (const [platformChannelId, meta] of fresh) {
    if (signal.aborted) break;
    try {
      const verdict = await verifyCandidateChannel(platformChannelId, {
        signal,
        budget,
      });
      if (!verdict.licensed) {
        rejected += 1;
        continue;
      }
      if (store) {
        await store
          .queueChannel(
            {
              platformChannelId,
              displayName: meta.title,
              licenseNumber: verdict.licenseNumber,
              licenseAgency: verdict.agency,
              licenseVerifiedAt: new Date(),
              uploadsPlaylistId: verdict.uploadsPlaylistId,
              discoveredVia: meta.via === 'description-link' ? 'description-link' : 'search',
            },
            signal,
          )
          .catch((failure: unknown) => {
            throw new DiscoveryStoreFailure(failure);
          });
      } else {
        await dbi!
          .insert(clipChannel)
          .values({
            platform: 'youtube',
            platformChannelId,
            displayName: meta.title,
            licenseNumber: verdict.licenseNumber,
            licenseAgency: verdict.agency,
            licenseVerifiedAt: new Date(),
            uploadsPlaylistId: verdict.uploadsPlaylistId,
            discoveredVia: meta.via === 'description-link' ? 'description-link' : 'search',
            reviewStatus: 'pending',
          })
          .onConflictDoNothing();
      }
      queued += 1;
    } catch (err) {
      if (err instanceof DiscoveryStoreFailure) throw err.failure;
      if (
        err instanceof ClipQuotaDeferred ||
        (err instanceof PlatformError && err.code === 'quota_exceeded')
      ) {
        log.warn('discover-clip-channels: quota exhausted during verify, stopping', { queued });
        break;
      }
      log.error('discover-clip-channels: verify failed', err, { platformChannelId });
    }
  }

  log.info('discover-clip-channels: done', {
    queued,
    rejectedUnlicensed: rejected,
    unitsSpentSearch: unitsSpent,
  });
}
