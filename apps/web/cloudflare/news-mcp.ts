import { NEW_SOURCE_MAX_AGE_DAYS, POST_URL, officialHandles, parsePublish, snowflakeTime, type PublishRoster, type PublishSource } from '../lib/news/publish';
import { TOURNAMENT_ROSTER_LIMIT, editD1TournamentRoster, foldRosterText } from '@tsukimi/db/d1/correction-roster';
import { LINK_HEAD_BYTES, LinkStatusError, linkImageFrom, lookupFailure, nextLinkRead } from '../lib/news/link-image';
import { japaneseName, titleCase } from '../lib/news/names';
import { REVIEW_MODEL, answerOf, checkNames, checkWording, reviewRequest, type Wording, type WordingDraft } from '../lib/news/wording';
import type { NewsText } from '../lib/news/kinds';
import { NEWS_KINDS } from '../lib/news/kinds';
import type { NewsDb } from '../lib/news/read';
import { BOT_USER_AGENT, readPostMedia, type PostMedia } from '../lib/news/x-media';

/**
 * POST /api/news/mcp — the only writer of the news database (NEWS_DB), used by
 * the hourly Grok Bot routine through a remote MCP connector. Runs before
 * OpenNext. Static bearer token (Grok cannot sign requests), no browser
 * origins, a per-client rate limit ahead of the token check, 16 KiB bodies
 * read incrementally, and every new source post confirmed through X oEmbed.
 * A new post's own picture is read from X's embed JSON, so every tile has one.
 * Publishing has no write cap; withdrawals (10 a day) and the paid outbound
 * calls (Gemini reviews 60, and 30 lookups a day of linked store, event and
 * ticket pages) are capped inside the database (see migrations/news/). New or changed wording is reviewed by
 * Gemini before anything is written.
 *
 * news_roster (2026-11-22) is the one tool that writes APP_DB: a tournament team the routine read on X, saved to
 * app_tournament_roster for the collaborator reviewer's lookup_roster, with live streams of the team's VSPO members
 * queued for another review (app_review_recheck). See newsRoster.
 */

export interface NewsMcpEnv {
  NEWS_DB?: NewsDb;
  NEWS_MCP_TOKEN?: string;
  NEWS_MCP_RATE_LIMITER?: { limit(options: { key: string }): Promise<{ success: boolean }> };
  APP_DB?: NewsDb;
  /** Gemini API key for the wording review; without it nothing new is published. */
  GEMINI_API_KEY?: string;
  /** Vertex AI key for the wording review (project gemini-tts); when set it is used instead of GEMINI_API_KEY. */
  VERTEX_API_KEY?: string;
}

export interface NewsMcpDeps {
  now(): Date;
  /** How long a request body may take to arrive; 5 s unless a test shortens it. */
  bodyDeadlineMs?: number;
  /** The post's real author handle, or null when X says it does not exist. Throws when X cannot answer. */
  postAuthor(handle: string, statusId: string): Promise<string | null>;
  /** A linked page's preview image, or null when it names none. Throws when the page cannot be read. */
  linkImage?(url: string): Promise<string | null>;
  /** A post's media and author picture from X's embed JSON, or null when X has no such post. Throws when X cannot answer. Without it nothing is read. */
  postMedia?(statusId: string): Promise<PostMedia | null>;
  /** Gemini's reviewed title and summary for a draft (checked by the caller). Throws when the review is unavailable. */
  reviewWording?(env: NewsMcpEnv, draft: WordingDraft): Promise<unknown>;
  roster(env: NewsMcpEnv): Promise<PublishRoster>;
}

const PROTOCOLS = ['2025-03-26', '2025-06-18', '2025-11-25'];
const BODY_LIMIT = 16_384;
const BODY_DEADLINE_MS = 5_000;
/** Posts one item may cite; follow-ups beyond it are refused, which bounds the feed's source reads. */
const ITEM_SOURCE_CAP = 16;
const DAY_MS = 86_400_000;
const RESPONSE_LIMIT = 24_576;
// Publishing has no write cap (owner, launch 2026-10-09: "just add everything first"); the old
// hourly and daily rows in news_budget are no longer written. Only paid outbound calls are capped:
// per JST day, each charged before it is sent; must match news_call_budget's CHECK.
const REVIEW_CAP = 60;
const STORE_CAP = 30;
/** How long news_context offers an item without any picture for a fresh read of its posts' media. */
const MEDIA_RETRY_DAYS = 3;
/** The most posts one read of an item's media asks X about (its oldest posts first). */
const MEDIA_SOURCES = 4;
/** After a failed read of an item's posts on X: wait 1 h, 2 h, then 4 h; stop after four failures in a row. */
const MEDIA_WAIT_HOURS = [1, 2, 4];
const MEDIA_MAX_FAILURES = 4;
const MEDIA_WARNING = "image: X could not show the post's media now; news_retry_image reads it again";
const isAccountPicture = (url: string | null | undefined) => !!url && url.startsWith('https://pbs.twimg.com/profile_images/');

/** Where a stored picture came from (migration news/0004); null for older rows or an unanswered read. */
type ImageOrigin = 'caller' | 'own' | 'related' | 'account' | 'cleared' | 'none';
const ORIGINS = new Set<string>(['caller', 'own', 'related', 'account', 'cleared', 'none']);
/** A stored row's origin; older rows carry none, so it is inferred from the picture itself. */
const originOf = (imageUrl: string | null | undefined, origin: string | null | undefined): ImageOrigin | null =>
  origin && ORIGINS.has(origin) ? (origin as ImageOrigin) : imageUrl ? (isAccountPicture(imageUrl) ? 'account' : 'own') : null;

/** When an item whose posts X could not show may be read again: never after the last allowed failure. */
function mediaDueAt(failures: number, checkedAt: string | null): number | null {
  if (failures >= MEDIA_MAX_FAILURES) return null;
  if (failures === 0 || !checkedAt) return 0;
  return Date.parse(checkedAt) + MEDIA_WAIT_HOURS[Math.min(failures, MEDIA_WAIT_HOURS.length) - 1]! * 3_600_000;
}

/**
 * One X attachment however its URL is written: the modern extensionless form with ?format=&name= and the
 * classic .jpg/.png form name the same picture. Only pbs.twimg.com paths; anything else has no key.
 */
function attachmentKey(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.hostname !== 'pbs.twimg.com') return null;
    return u.pathname.replace(/\.(?:jpe?g|png|webp|gif)$/i, '');
  } catch {
    return null;
  }
}

/**
 * The picture a caller named from a related post (image_from), checked against that post as X shows it:
 * it must hold the picture (image_url, else its first) and be by a trusted author. Otherwise a warning.
 * The stored URL is always the one X gives for that attachment.
 */
async function relatedPicture(
  deps: NewsMcpDeps, from: { statusId: string }, named: string | null, trusted: Set<string>, seen: Map<string, PostMedia | null | 'failed'>,
): Promise<{ image: string | null; warning?: string }> {
  if (!deps.postMedia) return { image: null };
  let got = seen.get(from.statusId);
  if (got === undefined) {
    try {
      got = await deps.postMedia(from.statusId);
    } catch {
      got = 'failed';
    }
    seen.set(from.statusId, got);
  }
  if (got === 'failed') return { image: null, warning: 'image_from: X could not show that post now; its picture was not used' };
  if (!got || got.media.length === 0) return { image: null, warning: 'image_from: that post has no picture; not used' };
  if (!got.author || !trusted.has(got.author.toLowerCase())) {
    return { image: null, warning: `image_from: @${got.author ?? 'unknown'} is not this item's source account, VSPO or a member; not used` };
  }
  if (!named) return { image: got.media[0]! };
  const key = attachmentKey(named);
  const match = key ? got.media.find((m) => attachmentKey(m) === key) : undefined;
  return match ? { image: match } : { image: null, warning: 'image_from: that post does not show image_url; not used' };
}

/**
 * The best picture these posts give, in order: the first media (a post's own, else its quoted
 * post's), else the first author picture. `failed` says X could not answer for one of them;
 * `consulted` lists the posts weighed under these rules, in order (`asked` counts them). `seen` keeps
 * each answer for a conflict retry.
 */
async function postsPicture(deps: NewsMcpDeps, statusIds: string[], seen = new Map<string, PostMedia | null | 'failed'>()) {
  let image: string | null = null;
  let avatar: string | null = null;
  let failed = false;
  const consulted: string[] = [];
  for (const statusId of statusIds) {
    if (!deps.postMedia) break;
    let got = seen.get(statusId);
    if (got === undefined) {
      try {
        got = await deps.postMedia(statusId);
      } catch {
        got = 'failed';
      }
      seen.set(statusId, got);
    }
    consulted.push(statusId);
    if (got === 'failed') failed = true;
    else if (got) {
      image ??= got.image;
      avatar ??= got.avatar;
    }
    if (image) break;
  }
  return { image, avatar, failed, asked: consulted.length, consulted };
}
/**
 * Marks the item's posts X answered for (with media or without): news_retry_image reads only the
 * others. Only posts postsPicture weighed (`consulted`) count: an image_from read of a cited post is
 * judged by stricter rules, and its refusal says nothing about the post's own picture. Statements for
 * the item's write batch, so a write that fails records nothing.
 */
function answeredPosts(db: NewsDb, itemId: string, consulted: string[], seen: Map<string, PostMedia | null | 'failed'>) {
  const answered = consulted.filter((s) => seen.has(s) && seen.get(s) !== 'failed');
  return answered.length === 0 ? [] : [
    db.prepare('UPDATE news_source SET media_answered = 1 WHERE item_id = ?1 AND status_id IN (SELECT value FROM json_each(?2))')
      .bind(itemId, JSON.stringify(answered)),
  ];
}
const JST = 9 * 3_600_000;
const utf8 = new TextEncoder();
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

const json = (status: number, value?: unknown, headers: Record<string, string> = {}) =>
  new Response(value === undefined ? null : JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  });

/** Compare secrets without leaking their length or prefix through timing. */
async function sameSecret(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([a, b].map((v) => crypto.subtle.digest('SHA-256', utf8.encode(v))));
  const ax = new Uint8Array(x!), ay = new Uint8Array(y!);
  let diff = 0;
  for (let i = 0; i < ax.length; i++) diff |= ax[i]! ^ ay[i]!;
  return diff === 0;
}

const TOOLS = [
  {
    name: 'news_context',
    description:
      'Read before searching: the newest items already on vspodex.app/events (id, kind, status, ja/en title, dates, source post IDs), ' +
      'the VSPO roster (slug, names, X handles), the Gemini reviews and page lookups ("store": store, event and ticket pages) left ' +
      'today (JST), and image_retry: listed items whose linked page image may be written or read again (see news_retry_image). Read-only.',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', additionalProperties: false, properties: { limit: { type: 'integer', minimum: 1, maximum: 40, default: 25 } } },
  },
  {
    name: 'news_publish',
    description:
      'Publish one VSPO news item, or update the item that already has one of these source posts. Sources must be X post URLs; ' +
      'each new one is checked on X and its real author recorded. Plain text only. There is no write cap; new or changed wording is reviewed by Gemini first, and an identical re-publish writes nothing.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'importance', 'title', 'summary', 'sources'],
      properties: {
        kind: { type: 'string', enum: [...NEWS_KINDS] },
        importance: { type: 'integer', enum: [1, 2, 3], description: '3 = major official announcement (needs an official source)' },
        title: { $ref: '#/$defs/text', description: 'At most 80 characters per locale; ja or en required' },
        summary: { $ref: '#/$defs/text', description: 'At most 280 characters per locale' },
        members: { type: 'array', maxItems: 12, items: { type: 'string' }, description: 'Roster slugs or names from news_context' },
        starts_at: { type: ['string', 'null'], description: 'ISO 8601 with offset: release, stream or event start' },
        ends_at: { type: ['string', 'null'], description: 'ISO 8601 with offset: deadline or last day' },
        sources: { type: 'array', minItems: 1, maxItems: 4, items: { type: 'string' }, description: 'https://x.com/<handle>/status/<id>' },
        image_url: {
          type: ['string', 'null'],
          description: "The post's first pbs.twimg.com image. Optional: when omitted, the endpoint reads the post's media itself " +
            "(the quoted post's for a quote, else the author's picture). With image_from, the picture of that post to use.",
        },
        image_from: {
          type: ['string', 'null'],
          description: 'Only for a post with no picture of its own: the X post that shows the same product or event (an earlier ' +
            "post by the same account, or VSPO's or a member's). Its picture (image_url, or its first) is used if that post shows it " +
            "and is by the item's source account, VSPO or a member; otherwise it is dropped with a warning. Never fan art.",
        },
        stream_url: {
          type: ['string', 'null'],
          description: "The stream the post names, if any: a YouTube or Twitch video (the tile opens it on VspoDex only when it is that " +
            "member's stream there), or a TwitCasting caster or movie, a niconico live (live.nicovideo.jp/watch/lv…) or a Twitch channel " +
            '(twitch.tv/<login>), which the tile links out to.',
        },
        link_url: {
          type: ['string', 'null'],
          description: 'The official page the post links to, if any (follow its t.co link): a store.vspo.jp product, an event.vspo.jp event ' +
            "page or a vspo.zaiko.io ticket page. The tile links out to it, and the page's preview image becomes the tile image. " +
            'If the page cannot be read, the warning says when it can be read again (news_context then lists the item under image_retry).',
        },
        clear: {
          type: 'array',
          items: { type: 'string', enum: ['starts_at', 'ends_at', 'image_url', 'stream_url', 'link_url', 'members'] },
          description: 'On an update, fields to remove from the stored item. Omitted or null fields keep their stored value.',
        },
      },
      $defs: {
        text: {
          type: 'object',
          additionalProperties: false,
          properties: { ja: { type: 'string' }, en: { type: 'string' }, 'zh-Hant': { type: 'string' }, 'zh-Hans': { type: 'string' } },
        },
      },
    },
  },
  {
    name: 'news_withdraw',
    description: 'Hide an item this routine published by mistake (wrong, duplicate or not VSPO news). Max 10 per JST day.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'reason'],
      properties: { id: { type: 'string', pattern: '^x-[0-9]{15,20}$' }, reason: { type: 'string', maxLength: 200 } },
    },
  },
  {
    name: 'news_retry_image',
    description:
      "Read again the picture of one item news_context lists under image_retry: its linked store, event or ticket page (a site " +
      "sometimes refuses a read), or, for an item without a linked page or a picture, its posts' media on X. One item a run. Each " +
      'page read counts against the 30 page lookups a JST day; after a failed read the item waits 1 h, then 2 h and 4 h, and after ' +
      'four failures in a row only an update reads it again.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: { id: { type: 'string', pattern: '^x-[0-9]{15,20}$' } },
    },
  },
  {
    name: 'news_roster',
    description:
      'Save one tournament or custom-match team that includes a VSPO member, from the X post that lists the teams (often as ' +
      "an image). VspoDex's collaborator reviewer reads these rosters when a member's stream is reviewed, so teammates get " +
      'linked even when titles name nobody. One team per call; saving the same tag, team and tier again replaces it (use that ' +
      "for a substitution). The post is checked on X and its images are kept as sources. Live streams of the team's VSPO " +
      'members are queued for another review.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['tag', 'team', 'members', 'source'],
      properties: {
        tag: { type: 'string', pattern: '^[a-z0-9-]{1,32}$', description: 'Lowercase id of the tournament and edition, the same for all its teams (e.g. vspogg-apex-2)' },
        team: { type: 'string', maxLength: 80, description: 'The team as the list names it, or チーム<n> by its place in reading order' },
        tier: { type: 'string', maxLength: 24, description: 'Division or tier, only if the tournament has them' },
        aliases: {
          type: 'array', maxItems: 8, items: { type: 'string', maxLength: 40 },
          description: 'How stream titles may name the team: abbreviations or number forms (e.g. "CC NEXT", "チーム5")',
        },
        members: {
          type: 'array', minItems: 1, maxItems: 8,
          description: 'Everyone on the team as the list prints them; VSPO members by a roster name from news_context. Coaches with role COACH.',
          items: {
            type: 'object', additionalProperties: false, required: ['name'],
            properties: { name: { type: 'string', maxLength: 60 }, role: { type: 'string', maxLength: 16 } },
          },
        },
        source: {
          type: 'string',
          description: "https://x.com/<handle>/status/<id>: the post that lists this team, at most 30 days old, by @Vspo77, @VSPO_EN or a " +
            "VSPO member's own account (an organiser's list counts when the organiser is a member; otherwise the member's own post about her team, which may quote the list)",
        },
      },
    },
  },
];

class ToolError extends Error {
  constructor(readonly errors: string[]) {
    super(errors.join('; '));
  }
}

/** JST period keys: 'd:2026-10-08', and 'w:2026-10-08' for withdrawals. */
function periods(now: Date) {
  const local = new Date(now.getTime() + JST).toISOString();
  const dayStart = Date.parse(`${local.slice(0, 10)}T00:00:00Z`) - JST;
  return {
    day: `d:${local.slice(0, 10)}`,
    withdraw: `w:${local.slice(0, 10)}`,
    nextDay: iso(dayStart + 86_400_000),
    pruneBefore: `${new Date(now.getTime() + JST - 3 * 86_400_000).toISOString().slice(0, 10)}`,
  };
}

async function rows<T>(db: NewsDb, sql: string, ...values: unknown[]): Promise<T[]> {
  const [receipt] = await db.batch([db.prepare(sql).bind(...values)]);
  if (receipt?.success !== true || !Array.isArray(receipt.results)) throw new Error('Invalid news receipt');
  return receipt.results as T[];
}

/** Gemini reviews and store lookups (linked store, event and ticket pages) left today; writes themselves are not capped. */
async function remaining(db: NewsDb, now: Date) {
  const day = periods(now).day.slice(2);
  const used = await rows<{ kind: string; used: number }>(db, 'SELECT kind, used FROM news_call_budget WHERE day = ?1', day);
  const of = (kind: string) => used.find((r) => r.kind === kind)?.used ?? 0;
  return { reviews: REVIEW_CAP - of('review'), store: STORE_CAP - of('store') };
}

async function newsContext(db: NewsDb, roster: PublishRoster | null, now: Date, args: Record<string, unknown>, readsMedia: boolean) {
  const limit = Number.isInteger(args.limit) ? Math.min(40, Math.max(1, Number(args.limit))) : 25;
  const items = await rows<Record<string, string>>(
    db,
    `SELECT i.id, i.kind, i.status, i.title, i.starts_at AS startsAt, i.ends_at AS endsAt, i.last_posted_at AS lastPostedAt,
      (SELECT group_concat(status_id) FROM news_source s WHERE s.item_id = i.id) AS sources,
      CASE WHEN i.status = 'published' AND i.link_url IS NOT NULL AND i.link_image_url IS NULL
        THEN coalesce((SELECT json_array(read_id, checked_at, failures, image) FROM news_link_check WHERE link_url = i.link_url), '[]') END AS pendingRead,
      CASE WHEN i.status = 'published' AND i.link_url IS NULL AND i.image_url IS NULL AND i.image_origin IS NULL AND i.last_posted_at >= ?2
        THEN json_array(i.media_failures, i.media_checked_at) END AS pendingMedia
     FROM news_item i INDEXED BY news_item_recent ORDER BY i.last_posted_at DESC LIMIT ?1`,
    limit,
    iso(now.getTime() - MEDIA_RETRY_DAYS * DAY_MS),
  );
  const budget = await remaining(db, now);
  // Listed items whose store image may be written now (a read already found it) or read again
  // (none of those while no store lookup is left), and items with no picture yet whose posts X
  // may be asked again now. The routine takes the first, so the least recently tried comes first.
  const imageRetry = items.flatMap((i): { id: string; tried: string }[] => {
    if (i.pendingMedia) {
      // No picture, no store link, not cleared and not answered empty: free, a few days only, with backoff.
      const [failures, checkedAt] = JSON.parse(i.pendingMedia) as [number, string | null];
      const due = mediaDueAt(failures, checkedAt);
      return readsMedia && due !== null && due <= now.getTime() ? [{ id: i.id!, tried: checkedAt ?? '' }] : [];
    }
    if (!i.pendingRead) return [];
    const [readId, checkedAt, failures, image = null] = JSON.parse(i.pendingRead) as [string?, string?, number?, (string | null)?];
    const check = readId && checkedAt && typeof failures === 'number' ? { readId, checkedAt, failures, image } : null;
    return storedImage(check) || (budget.store > 0 && !linkReadWait(check, now)) ? [{ id: i.id!, tried: check?.checkedAt ?? '' }] : [];
  }).sort((a, b) => a.tried.localeCompare(b.tried)).map((r) => r.id);
  return {
    now: iso(now.getTime()),
    budget,
    image_retry: imageRetry,
    items: items.map((i) => {
      const title = JSON.parse(i.title!) as Record<string, string>;
      return { id: i.id, kind: i.kind, status: i.status, title: { ja: title.ja, en: title.en }, starts_at: i.startsAt, ends_at: i.endsAt,
        last_posted_at: i.lastPostedAt, sources: (i.sources ?? '').split(',').filter(Boolean) };
    }),
    roster: (roster ?? []).map((m) => ({ slug: m.slug, names: m.names.slice(0, 3), x: m.xHandles })),
    ...(roster ? {} : { warnings: ['roster unavailable; member names are not listed'] }),
  };
}

interface Existing {
  id: string; kind: string; importance: number; title: string; summary: string; members: string; startsAt: string | null;
  endsAt: string | null; imageUrl: string | null; streamRef: string | null; linkUrl: string | null; linkImageUrl: string | null;
  wordingHash: string | null; status: string; lastPostedAt: string;
  imageOrigin: string | null; mediaFailures: number; mediaCheckedAt: string | null; mediaAfter: string | null;
}

/** Another write landed between this publish's reads and its write batch. */
const conflict = (error: unknown) =>
  /UNIQUE constraint|PRIMARY KEY|news_item revision conflict|news_source cap|news_source item not published/i.test(String((error as Error)?.message ?? error));

/** SHA-256 hex of a value as JSON, object keys in a fixed order. */
async function digest(value: unknown) {
  const canonical = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(canonical)
      : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, canonical(x)]))
        : v;
  const bytes = await crypto.subtle.digest('SHA-256', utf8.encode(JSON.stringify(canonical(value))));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function newsPublish(
  db: NewsDb, env: NewsMcpEnv, deps: NewsMcpDeps, roster: PublishRoster, now: Date, args: unknown, attempt = 1,
  // What attempt 1 already got from Gemini and the store, for a conflict retry.
  reviews = new Map<string, Wording>(),
  links = new Map<string, LinkRead>(),
  media = new Map<string, PostMedia | null | 'failed'>(),
): Promise<unknown> {
  const parsed = parsePublish(args, { now, roster });
  if (!parsed.ok) throw new ToolError(parsed.errors);
  const value = parsed.value;
  const warnings = value.unknownMembers.map((n) => `unknown member dropped: ${n}`);

  const known = await rows<{ statusId: string; itemId: string; handle: string; postedAt: string; official: number }>(
    db,
    `SELECT status_id AS statusId, item_id AS itemId, handle, posted_at AS postedAt, official
     FROM news_source WHERE status_id IN (SELECT value FROM json_each(?1)) ORDER BY posted_at, status_id`,
    JSON.stringify(value.sources.map((s) => s.statusId)),
  );
  // Every cited post that is already stored must belong to the same item.
  const owners = [...new Set(known.map((k) => k.itemId))];
  if (owners.length > 1) throw new ToolError([`sources: these posts belong to different items (${owners.join(', ')}); publish them separately`]);
  const unseen = value.sources.filter((s) => !known.some((k) => k.statusId === s.statusId));
  const oldest = now.getTime() - NEW_SOURCE_MAX_AGE_DAYS * DAY_MS;
  for (const source of unseen) {
    if (Date.parse(source.postedAt) < oldest) {
      throw new ToolError([`sources: post ${source.statusId} is older than ${NEW_SOURCE_MAX_AGE_DAYS} days; only an item that already cites it may`]);
    }
  }

  // Read the item before asking X, so everything below merges against one
  // revision; the write names the next one and fails if another write landed.
  const id = owners[0] ?? value.id;
  const [old] = await rows<Existing & { sourceCount: number; sourceHandles: string | null; newestSource: string | null; revision: number }>(
    db,
    `SELECT id, kind, importance, title, summary, members, starts_at AS startsAt, ends_at AS endsAt, image_url AS imageUrl,
      stream_ref AS streamRef, link_url AS linkUrl, link_image_url AS linkImageUrl, wording_hash AS wordingHash, status, last_posted_at AS lastPostedAt, revision,
      image_origin AS imageOrigin, media_failures AS mediaFailures, media_checked_at AS mediaCheckedAt, media_after AS mediaAfter,
      (SELECT max(posted_at) FROM news_source WHERE item_id = ?1) AS newestSource,
      (SELECT count(*) FROM news_source WHERE item_id = ?1) AS sourceCount,
      (SELECT group_concat(handle) FROM news_source WHERE item_id = ?1) AS sourceHandles FROM news_item WHERE id = ?1`,
    id,
  );
  if (old?.status === 'withdrawn') throw new ToolError([`id: ${id} was withdrawn; it is not republished`]);
  if ((old?.sourceCount ?? 0) + unseen.length > ITEM_SOURCE_CAP) {
    throw new ToolError([`sources: ${id} already cites ${old?.sourceCount} posts (at most ${ITEM_SOURCE_CAP}); publish newer news as a new item`]);
  }
  const official = officialHandles(roster);
  const sources: PublishSource[] = [];
  for (const source of value.sources) {
    const stored = known.find((k) => k.statusId === source.statusId);
    if (stored) {
      sources.push({ ...source, handle: stored.handle, official: stored.official === 1 });
      continue;
    }
    let author: string | null;
    try {
      author = await deps.postAuthor(source.handle, source.statusId);
    } catch {
      throw new ToolError(['sources: X could not confirm the post now; retry next run']);
    }
    if (!author) throw new ToolError([`sources: post ${source.statusId} not found on X`]);
    // The status ID decides the post; the URL's handle is only the caller's claim.
    sources.push({ ...source, handle: author, official: official.has(author.toLowerCase()) });
  }
  if (value.importance === 3 && !sources.some((s) => s.official)) {
    throw new ToolError([`importance 3 needs an official VSPO or member source (verified author ${sources.map((s) => `@${s.handle}`).join(', ')})`]);
  }

  const fresh = sources.filter((s) => !known.some((k) => k.statusId === s.statusId));
  // Omitted or null fields keep the stored value; only an explicit clear removes one.
  const clear = new Set(value.clear);
  const keep = <V>(field: (typeof value.clear)[number], next: V | null, stored: V | null | undefined): V | null =>
    clear.has(field) ? null : (next ?? stored ?? null);
  // The item's picture. In order: the caller's own image; stored own media; a new post's own media
  // (or its quoted post's); a related post's checked picture (image_from); a stored related picture; the
  // stored account picture; a new post's account picture. An explicit clear stores none and stops
  // rediscovery from the posts already cited; a new post may set a picture again.
  const oldOrigin = originOf(old?.imageUrl, old?.imageOrigin);
  const keptOwn = old?.imageUrl && (oldOrigin === 'own' || oldOrigin === 'caller') ? old.imageUrl : null;
  const keptRelated = oldOrigin === 'related' ? old!.imageUrl : null;
  const keptAccount = oldOrigin === 'account' ? old!.imageUrl : null;
  const clearing = clear.has('image_url');
  // image_url alone is the post's own picture, as before; with image_from it names the related post's.
  const sentOwn = value.imageFrom ? null : value.imageUrl;
  // An explicit clear covers every post the item cited then: posts at or before media_after never
  // give it a picture automatically. A clear now covers this request's posts too.
  const boundary = clearing
    ? [old?.newestSource ?? '', ...sources.map((s) => s.postedAt)].sort().at(-1) || null
    : (old?.mediaAfter ?? null);
  const afterBoundary = (s: PublishSource) => !boundary || s.postedAt > boundary;
  // New posts, plus (on a conflict retry) posts whose answers the first attempt already has: a
  // competing write may have stored them meanwhile, and their pictures must not be lost, unless
  // that write cleared the picture and so covered them.
  const lookIn = sources.filter((s) => afterBoundary(s) && (fresh.includes(s) || media.has(s.statusId))).map((s) => s.statusId);
  const fromX = clearing || sentOwn || keptOwn || lookIn.length === 0
    ? { image: null, avatar: null, failed: false, asked: 0, consulted: [] as string[] }
    : await postsPicture(deps, lookIn, media);
  // A related picture only for an item still without one of its own: X shows the post's own media first.
  // Trusted: VSPO, members, and every account the item cites (stored or in this request).
  const trusted = new Set([...official, ...sources.map((s) => s.handle.toLowerCase()),
    ...(old?.sourceHandles ?? '').split(',').filter(Boolean).map((h) => h.toLowerCase())]);
  const related = !clearing && value.imageFrom && !sentOwn && !keptOwn && !fromX.image
    ? await relatedPicture(deps, value.imageFrom, value.imageUrl, trusted, media)
    : { image: null };
  if (related.warning) warnings.push(related.warning);
  const [pictureUrl, pictureOrigin]: [string | null, ImageOrigin | null] = clearing ? [null, 'cleared']
    : sentOwn ? [sentOwn, 'caller']
      : keptOwn ? [keptOwn, oldOrigin]
        : fromX.image ? [fromX.image, 'own']
          : related.image ? [related.image, 'related']
            : keptRelated ? [keptRelated, 'related']
              : keptAccount ? [keptAccount, 'account']
                : fromX.avatar ? [fromX.avatar, 'account']
                  // A read X could not answer stays retryable, whatever older posts gave (news_retry_image
                  // reads only posts after a clear's boundary that X has not answered for).
                  : fromX.failed ? [null, null]
                    // X answered empty for every post of a new item: nothing to retry.
                    : fromX.asked > 0 && !old ? [null, 'none']
                      // Otherwise the state the older posts left stands: settled ('none', 'cleared') or
                      // still unresolved (null), which a new post's empty answer does not settle.
                      : [null, oldOrigin === 'cleared' || oldOrigin === 'none' ? oldOrigin : null];
  // Failed reads in a row: one more when this read failed and found nothing; reset by a picture.
  const readNow = fromX.asked > 0;
  const mediaFailures = !readNow ? (old?.mediaFailures ?? 0)
    : pictureUrl ? 0
      : fromX.failed ? (old?.mediaFailures ?? 0) + 1
        : (old?.mediaFailures ?? 0);
  const mediaCheckedAt = readNow ? iso(deps.now().getTime()) : (old?.mediaCheckedAt ?? null);
  const merged = {
    kind: value.kind,
    importance: value.importance,
    title: JSON.stringify(old ? { ...JSON.parse(old.title), ...value.title } : value.title),
    summary: JSON.stringify(old ? { ...JSON.parse(old.summary), ...value.summary } : value.summary),
    members: JSON.stringify(clear.has('members') ? [] : value.members.length || !old ? value.members : JSON.parse(old.members)),
    startsAt: keep('starts_at', value.startsAt, old?.startsAt),
    endsAt: keep('ends_at', value.endsAt, old?.endsAt),
    imageUrl: pictureUrl,
    imageOrigin: pictureOrigin,
    mediaFailures: Math.min(mediaFailures, 100),
    mediaCheckedAt,
    mediaAfter: boundary,
    streamRef: keep('stream_url', value.streamRef, old?.streamRef),
    linkUrl: keep('link_url', value.linkUrl, old?.linkUrl),
  };
  if (fromX.failed && !merged.imageUrl) warnings.push(MEDIA_WARNING);
  // Validate what will be stored, not only what was sent.
  if (merged.startsAt && merged.endsAt && merged.endsAt < merged.startsAt) {
    throw new ToolError(['ends_at: the updated item would end before it starts; send both dates or clear ends_at']);
  }
  // Gemini reviews new or changed wording before anything is written. The hash is of the
  // wording as sent, so re-sending the same text neither calls Gemini nor writes.
  const draft = { title: JSON.parse(merged.title) as NewsText, summary: JSON.parse(merged.summary) as NewsText };
  const wordingHash = await digest({ title: value.title, summary: value.summary });
  if (old && old.wordingHash === wordingHash) {
    merged.title = old.title;
    merged.summary = old.summary;
  } else {
    const input: WordingDraft = {
        kind: merged.kind,
        startsAt: merged.startsAt,
        endsAt: merged.endsAt,
        members: (JSON.parse(merged.members) as string[]).map((slug) => {
          const member = roster.find((m) => m.slug === slug);
          return { slug, ja: member?.ja ?? member?.names[0] ?? slug, en: titleCase(slug) };
        }),
        ...draft,
        fresh: { title: Object.keys(value.title).sort(), summary: Object.keys(value.summary).sort() },
    };
    // A conflict retry redoes the publish against what the other write left. It reuses a review
    // only for the very same draft: if the stored languages changed, Gemini sees the new draft.
    const reviewKey = await digest(input);
    let reviewed = reviews.get(reviewKey);
    if (!reviewed) {
      const admission = await admitCall(db, deps, 'review');
      // Only a recorded store read can be 'lost'; a review is admitted or refused.
      if (!admission.admitted) {
        throw new ToolError([`wording review: ${REVIEW_CAP} reviews per day used; retry after ${'retryAfter' in admission ? admission.retryAfter : periods(deps.now()).nextDay}`]);
      }
      let answer: unknown;
      try {
        answer = await (deps.reviewWording ?? geminiReview)(env, input);
      } catch (error) {
        // The routine's retry rule matches this exact text, so the cause goes to the Worker log instead.
        console.warn(`news: wording review unavailable: ${error instanceof Error ? error.message : String(error)}`);
        throw new ToolError(['wording review unavailable now; retry next run']);
      }
      try {
        reviewed = checkWording(answer);
        checkNames(input, reviewed);
      } catch {
        throw new ToolError(['wording review returned unusable text; retry next run']);
      }
      reviews.set(reviewKey, reviewed);
    }
    merged.title = JSON.stringify(reviewed.title);
    merged.summary = JSON.stringify(reviewed.summary);
  }

  // Everything but the linked page's image is as stored: such a publish writes nothing, unless it
  // finds the image of a stored link that has none.
  // The same news as stored: decides, as an identical re-send, whether a store page may be read now.
  const sameExceptImage = !!old && fresh.length === 0 && old.kind === merged.kind && old.importance === merged.importance
    && old.title === merged.title && old.summary === merged.summary && old.members === merged.members
    && old.startsAt === merged.startsAt && old.endsAt === merged.endsAt && old.imageUrl === merged.imageUrl
    && old.streamRef === merged.streamRef && old.linkUrl === merged.linkUrl && old.wordingHash === wordingHash;
  // Picture bookkeeping only (an older row's origin, a failure count, a clear's boundary): written,
  // but never a reason to read a store page early.
  const samePictureState = !!old && (old.imageOrigin ?? null) === merged.imageOrigin && old.mediaFailures === merged.mediaFailures
    && (old.mediaAfter ?? null) === merged.mediaAfter;
  // The linked page's preview image: read for a new link, and for a stored link still without one
  // by a publish that writes anyway or by an identical re-send whose wait since the last failed read
  // is over; an image the page already gave is written without a read. Every read is recorded and
  // charged before it is sent, so re-sends never loop on the store.
  let linkImageUrl = merged.linkUrl && merged.linkUrl === old?.linkUrl ? old.linkImageUrl : null;
  let read: LinkRead | undefined;
  if (merged.linkUrl && !linkImageUrl) {
    read = links.get(merged.linkUrl);
    if (read === undefined) {
      read = await readLink(db, deps, merged.linkUrl, sameExceptImage);
      // A conflict retry reuses this result instead of asking the store again.
      links.set(merged.linkUrl, read);
    }
    const warning = linkWarning(read);
    if (warning) warnings.push(warning);
    if (read.kind === 'answered' && read.image) linkImageUrl = read.image;
  }
  const lastPostedAt = [old?.lastPostedAt ?? '', ...sources.map((s) => s.postedAt)].sort().at(-1)!;
  if (sameExceptImage && samePictureState && linkImageUrl === old.linkImageUrl) return { action: 'unchanged', id, warnings };

  // Each write is stamped at the time it is sent: X, Gemini or a refused first write may have
  // taken us past midnight.
  const write = (image: string | null, ...after: unknown[]) => {
    const writeNow = deps.now();
    const p = periods(writeNow);
    const at = iso(writeNow.getTime());
    return db.batch([
      db.prepare(
        `INSERT INTO news_item (id, kind, importance, title, summary, members, starts_at, ends_at, image_url, stream_ref, status, last_posted_at,
           created_at, updated_at, revision, link_url, link_image_url, wording_hash, image_origin, media_failures, media_checked_at, media_after)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'published', ?11, ?12, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)
         ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, importance = excluded.importance, title = excluded.title,
           summary = excluded.summary, members = excluded.members, starts_at = excluded.starts_at, ends_at = excluded.ends_at,
           image_url = excluded.image_url, stream_ref = excluded.stream_ref, link_url = excluded.link_url,
           link_image_url = excluded.link_image_url, wording_hash = excluded.wording_hash, updated_at = excluded.updated_at,
           revision = excluded.revision, image_origin = excluded.image_origin, media_failures = excluded.media_failures,
           media_checked_at = excluded.media_checked_at, media_after = excluded.media_after,
           last_posted_at = max(news_item.last_posted_at, excluded.last_posted_at)`,
      ).bind(id, merged.kind, merged.importance, merged.title, merged.summary, merged.members, merged.startsAt, merged.endsAt,
        merged.imageUrl, merged.streamRef, lastPostedAt, at, old ? old.revision + 1 : 0, merged.linkUrl, image, wordingHash,
        merged.imageOrigin, merged.mediaFailures, merged.mediaCheckedAt, merged.mediaAfter),
      // A plain INSERT: a post another publish claimed meanwhile fails the whole batch, budget included;
      // so do the cap and published-item triggers.
      ...fresh.map((s) =>
        db.prepare('INSERT INTO news_source (status_id, item_id, handle, posted_at, official) VALUES (?1, ?2, ?3, ?4, ?5)')
          .bind(s.statusId, id, s.handle, s.postedAt, s.official ? 1 : 0)),
      ...answeredPosts(db, id, fromX.consulted, media),
      ...after,
      db.prepare("DELETE FROM news_budget WHERE substr(period, 3, 10) < ?1").bind(p.pruneBefore),
    ]);
  };
  const message = (error: unknown) => String((error as Error)?.message ?? error);
  try {
    try {
      await write(linkImageUrl);
    } catch (error) {
      // An optional thumbnail the column refuses must never hold back the news: write it without one.
      if (!linkImageUrl || !/CHECK constraint/i.test(message(error)) || !/link_image_url/.test(message(error))) throw error;
      warnings.push("link_url: the page's image could not be stored; the post's own media is shown");
      // The page did answer: its image is not offered again, and a re-send has nothing else to write.
      const forget = forgetImage(db, merged.linkUrl!, linkImageUrl);
      linkImageUrl = null;
      if (sameExceptImage && samePictureState) {
        await db.batch([forget]);
        return { action: 'unchanged', id, warnings };
      }
      await write(null, forget);
    }
  } catch (error) {
    if (conflict(error)) {
      // Rolled back. Re-read once and redo the whole operation against what the other write left.
      if (attempt === 1) return newsPublish(db, env, deps, roster, now, args, 2, reviews, links, media);
      throw new ToolError(['sources: another publish is writing this item; retry next run']);
    }
    throw error;
  }
  return { action: old ? 'updated' : 'created', id, warnings };
}

/** What reading a linked store page gave: its answer (or the image it gave before), a failure, or no read and why. */
type LinkRead =
  | { kind: 'answered'; image: string | null }
  | { kind: 'failed'; reason: string; retryAt: string | null }
  | { kind: 'skipped'; warning?: string };

/**
 * A store page's last read (news_link_check): its token, when, the failed reads in a row since the
 * page last answered, and an image a read found that no item has stored yet.
 */
interface LinkCheck { readId: string; checkedAt: string; failures: number; image: string | null }

async function linkCheck(db: NewsDb, link: string): Promise<LinkCheck | null> {
  const [row] = await rows<LinkCheck>(db,
    'SELECT read_id AS readId, checked_at AS checkedAt, failures, image FROM news_link_check WHERE link_url = ?1', link);
  return row ?? null;
}

/**
 * The image a read of the page found and no item has stored yet: a write stores it without reading
 * the page again, whatever reads came since. Only forgetImage (an image an item refused) drops it.
 */
const storedImage = (check: LinkCheck | null) => check?.image ?? null;

/**
 * Why a page an item links without an image is not read again now by a publish that would
 * otherwise write nothing (a warning, or none once the page answered), or null when it may be:
 * never read, or past the wait after its last failed read and under the failure limit.
 */
function linkReadWait(check: LinkCheck | null, now: Date): { warning?: string } | null {
  if (!check) return null;
  if (check.failures === 0) return {};
  const due = nextLinkRead(check.checkedAt, check.failures);
  if (!due) return { warning: `link_url: the page could not be read ${check.failures} times in a row; only an update reads it again` };
  if (now.getTime() < Date.parse(due)) return { warning: `link_url: the page could not be read at ${check.checkedAt}; it can be read again after ${due}` };
  return null;
}

/** The warning a link read gives the routine; a found image gives none. */
function linkWarning(read: LinkRead): string | undefined {
  if (read.kind === 'skipped') return read.warning;
  if (read.kind === 'failed') {
    return `link_url: the page could not be read now (${read.reason}); ${read.retryAt ? `it can be read again after ${read.retryAt}` : 'only an update reads it again'}`;
  }
  return read.image ? undefined : 'link_url: that page has no preview image';
}

/**
 * The preview image of the store page `link`. An image a read already found is used without a
 * read. Otherwise the page is read, recorded and charged first. `resend` is a publish that would
 * otherwise write nothing (an identical re-send, or news_retry_image): it reads only when
 * linkReadWait allows. Any other publish writes anyway, so it reads at once.
 */
async function readLink(db: NewsDb, deps: NewsMcpDeps, link: string, resend: boolean): Promise<LinkRead> {
  const check = await linkCheck(db, link);
  const stored = storedImage(check);
  if (stored) return { kind: 'answered', image: stored };
  if (resend) {
    const wait = linkReadWait(check, deps.now());
    if (wait) return { kind: 'skipped', ...wait };
  }
  // A re-send records its read only if the page's last read is still the one it saw, so two at
  // once ask the store once; the read is charged in the same batch and kept whatever follows.
  const readId = crypto.randomUUID();
  const admission = await admitCall(db, deps, 'store', { link, readId, ...(resend ? { observed: check?.readId ?? null } : {}) });
  if (!admission.admitted) {
    if ('lost' in admission) return { kind: 'skipped' };
    return { kind: 'skipped', warning: `link_url: ${STORE_CAP} store lookups per day used; the image can be read again after ${admission.retryAfter}` };
  }
  let image: string | null;
  try {
    image = await (deps.linkImage ?? readLinkPageImage)(link);
  } catch (error) {
    const read = admission.read!;
    return { kind: 'failed', reason: lookupFailure(error, link), retryAt: nextLinkRead(read.checkedAt, read.failures) };
  }
  // The answer is recorded now, apart from any item write, so a write that fails later leaves the
  // image for the next one. An image is kept whatever read came since; "no image" settles the page
  // only while this is still its last read, so it never hides a later failed read, and it never
  // drops an image another read found.
  await db.batch([image
    ? db.prepare('UPDATE news_link_check SET failures = 0, image = ?2 WHERE link_url = ?1').bind(link, image)
    : db.prepare('UPDATE news_link_check SET failures = 0 WHERE link_url = ?1 AND read_id = ?2').bind(link, readId)]);
  return { kind: 'answered', image };
}

/** The page's image could not be stored on an item: it is not offered again. */
const forgetImage = (db: NewsDb, link: string, image: string) =>
  db.prepare('UPDATE news_link_check SET image = NULL WHERE link_url = ?1 AND image = ?2').bind(link, image);

/**
 * news_retry_image: the image of one published item whose store link has none yet, under the same
 * rules as an identical re-send, written as the item's only change against the revision read.
 */
async function newsRetryImage(db: NewsDb, deps: NewsMcpDeps, args: Record<string, unknown>) {
  const id = typeof args.id === 'string' && /^x-\d{15,20}$/.test(args.id) ? args.id : null;
  if (!id) throw new ToolError(['id: x-<post id> from news_context image_retry']);
  const [item] = await rows<{ status: string; linkUrl: string | null; linkImageUrl: string | null } & MediaRetryRow>(
    db,
    `SELECT id, kind, status, link_url AS linkUrl, link_image_url AS linkImageUrl, image_url AS imageUrl, revision,
      image_origin AS imageOrigin, media_failures AS mediaFailures, media_checked_at AS mediaCheckedAt, media_after AS mediaAfter,
      last_posted_at AS lastPostedAt
     FROM news_item WHERE id = ?1`,
    id,
  );
  if (item?.status !== 'published') throw new ToolError([`id: no published item ${id}`]);
  if (!item.linkUrl) return retryPostMedia(db, deps, id, item);
  if (item.linkImageUrl) return { action: 'unchanged', id, warnings: [] };
  const read = await readLink(db, deps, item.linkUrl, true);
  const warning = linkWarning(read);
  const warnings = warning ? [warning] : [];
  if (read.kind !== 'answered' || !read.image) return { action: 'unchanged', id, warnings };
  // Written against the revision read above: any write since (an update, a withdrawal) fails it,
  // and the page's image waits for the next write.
  try {
    await db.batch([
      db.prepare('UPDATE news_item SET link_image_url = ?2, updated_at = ?3, revision = ?4 WHERE id = ?1')
        .bind(id, read.image, iso(deps.now().getTime()), item.revision + 1),
    ]);
  } catch (error) {
    const text = String((error as Error)?.message ?? error);
    if (/CHECK constraint/i.test(text) && /link_image_url/.test(text)) {
      await db.batch([forgetImage(db, item.linkUrl, read.image)]);
      return { action: 'unchanged', id, warnings: ["link_url: the page's image could not be stored; the post's own media is shown"] };
    }
    if (conflict(error)) throw new ToolError([`id: ${id} changed while its page was read; nothing was written`]);
    throw error;
  }
  return { action: 'updated', id, warnings };
}

interface MediaRetryRow {
  imageUrl: string | null; imageOrigin: string | null; mediaFailures: number; mediaCheckedAt: string | null; mediaAfter: string | null;
  lastPostedAt: string; revision: number;
}

/**
 * news_retry_image for an item without a store link: when it has no picture yet (not cleared, not
 * answered empty, recent, and its wait after a failed read is over), read on X the media of its posts
 * X has not answered for yet, oldest first, at most four a call. The outcome is written as the item's
 * only change, against the revision read, with the posts X answered for: the picture and its origin;
 * "none" once X has answered for every post with nothing; otherwise still pending, with one more
 * failure when a read failed (a later call carries on from the posts left).
 */
async function retryPostMedia(db: NewsDb, deps: NewsMcpDeps, id: string, item: MediaRetryRow) {
  const now = deps.now();
  const due = mediaDueAt(item.mediaFailures, item.mediaCheckedAt);
  const eligible = !item.imageUrl && item.imageOrigin === null && !!deps.postMedia && due !== null && due <= now.getTime()
    && item.lastPostedAt >= iso(now.getTime() - MEDIA_RETRY_DAYS * DAY_MS);
  if (!eligible) return { action: 'unchanged', id, warnings: [] };
  // Only posts after an explicit clear's boundary (the posts it covered never give a picture back)
  // that X has not answered for: one more row says whether any are left after this call.
  const unresolved = await rows<{ statusId: string }>(db,
    `SELECT status_id AS statusId FROM news_source WHERE item_id = ?1 AND posted_at > ?2 AND media_answered = 0
     ORDER BY posted_at, status_id LIMIT ${MEDIA_SOURCES + 1}`,
    id, item.mediaAfter ?? '');
  const batch = unresolved.slice(0, MEDIA_SOURCES).map((s) => s.statusId);
  const seen = new Map<string, PostMedia | null | 'failed'>();
  const read = await postsPicture(deps, batch, seen);
  const picture = read.image ?? read.avatar;
  // Without a picture the item stays pending while a read failed or posts are left; with none left
  // (or none to read at all) X has answered for every post, and nothing is retried.
  const origin: ImageOrigin | null = read.image ? 'own' : read.avatar ? 'account'
    : read.failed || unresolved.length > batch.length ? null : 'none';
  // A call that read without failing made progress, so the next waits for nothing.
  const failures = picture || !read.failed ? 0 : Math.min(item.mediaFailures + 1, 100);
  try {
    await db.batch([
      db.prepare(`UPDATE news_item SET image_url = ?2, image_origin = ?3, media_failures = ?4, media_checked_at = ?5,
          updated_at = ?5, revision = ?6 WHERE id = ?1`)
        .bind(id, picture, origin, failures, iso(deps.now().getTime()), item.revision + 1),
      ...answeredPosts(db, id, read.consulted, seen),
    ]);
  } catch (error) {
    if (conflict(error)) throw new ToolError([`id: ${id} changed while its posts were read; nothing was written`]);
    throw error;
  }
  return picture ? { action: 'updated', id, warnings: [] } : { action: 'unchanged', id, warnings: read.failed ? [MEDIA_WARNING] : [] };
}

/**
 * A store read to record with its charge, named by `readId`. `observed` (the page's last read as
 * this publish saw it, null for none) makes the charge and the record conditional on it.
 */
interface LinkStamp { link: string; readId: string; observed?: string | null }
type Recorded = { checkedAt: string; failures: number };
type Admission = { admitted: true; read?: Recorded } | { admitted: false; retryAfter: string } | { admitted: false; lost: true };

/**
 * Admits one outbound call (a Gemini review or a store lookup), charged just before it is sent
 * to the JST day it is sent on: X and the store may have taken the request past midnight. If the
 * charge itself crosses midnight, the call lands on the new day: an admitted charge is repeated
 * there (its read already recorded), and a refused one is tried there. When refused, `retryAfter`
 * is the end of the day that refused it; `lost` means another publish recorded a read first.
 */
async function admitCall(db: NewsDb, deps: NewsMcpDeps, kind: 'review' | 'store', stamp?: LinkStamp): Promise<Admission> {
  const at = deps.now();
  const first = await chargeCall(db, kind, at, stamp);
  if (first === 'lost') return { admitted: false, lost: true };
  const after = deps.now();
  const day = periods(after).day === periods(at).day ? null : after;
  if (first !== 'refused' && !day) return { admitted: true, read: first.read };
  if (day) {
    const again = await chargeCall(db, kind, day, first === 'refused' ? stamp : undefined);
    if (again === 'lost') return { admitted: false, lost: true };
    if (again !== 'refused') return { admitted: true, read: first === 'refused' ? again.read : first.read };
  }
  return { admitted: false, retryAfter: periods(day ?? at).nextDay };
}

/**
 * Charges one call of `kind` to the JST day of `now`, and records a store read with it: 'refused'
 * past the day's cap (the CHECK refuses it, and the read is not recorded either). A guarded stamp
 * charges and records only while the page's last read is the observed one, else 'lost'.
 */
async function chargeCall(db: NewsDb, kind: 'review' | 'store', now: Date, stamp?: LinkStamp): Promise<{ read?: Recorded } | 'refused' | 'lost'> {
  const p = periods(now);
  const day = p.day.slice(2);
  const guarded = stamp !== undefined && stamp.observed !== undefined;
  const statements = [
    // Both guarded statements test the same row in one transaction: they both run, or neither does.
    guarded
      ? db.prepare(`INSERT INTO news_call_budget (kind, day, used) SELECT ?1, ?2, 1
          WHERE NOT EXISTS (SELECT 1 FROM news_link_check WHERE link_url = ?3 AND read_id IS NOT ?4)
          ON CONFLICT (kind, day) DO UPDATE SET used = used + 1`).bind(kind, day, stamp.link, stamp.observed)
      : db.prepare('INSERT INTO news_call_budget (kind, day, used) VALUES (?1, ?2, 1) ON CONFLICT (kind, day) DO UPDATE SET used = used + 1')
        .bind(kind, day),
    ...(stamp
      ? [db.prepare(`INSERT INTO news_link_check (link_url, read_id, checked_at, failures) VALUES (?1, ?2, ?3, 1)
          ON CONFLICT (link_url) DO UPDATE SET read_id = excluded.read_id, checked_at = excluded.checked_at,
            failures = min(news_link_check.failures + 1, 99)
          ${guarded ? 'WHERE news_link_check.read_id IS ?4' : ''}
          RETURNING checked_at AS checkedAt, failures`).bind(stamp.link, stamp.readId, iso(now.getTime()), ...(guarded ? [stamp.observed] : []))]
      : []),
    db.prepare('DELETE FROM news_call_budget WHERE day < ?1').bind(p.pruneBefore),
  ];
  let receipts: Awaited<ReturnType<NewsDb['batch']>>;
  try {
    receipts = await db.batch(statements);
  } catch (error) {
    const text = String((error as Error)?.message ?? error);
    if (!/CHECK constraint/i.test(text) || !/\bused\b/.test(text)) throw error;
    return 'refused';
  }
  if (!stamp) return {};
  const row = receipts[1]?.results?.[0] as Recorded | undefined;
  return row ? { read: { checkedAt: row.checkedAt, failures: Number(row.failures) } } : 'lost';
}

async function newsWithdraw(db: NewsDb, now: Date, args: Record<string, unknown>) {
  const id = typeof args.id === 'string' && /^x-\d{15,20}$/.test(args.id) ? args.id : null;
  const reason = typeof args.reason === 'string' ? args.reason.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
  if (!id) throw new ToolError(['id: x-<post id> from news_context']);
  if (!reason) throw new ToolError(['reason: required']);
  const [item] = await rows<{ status: string }>(db, 'SELECT status FROM news_item WHERE id = ?1', id);
  if (item?.status !== 'published') throw new ToolError([`id: no published item ${id}`]);
  const p = periods(now);
  let receipts: Awaited<ReturnType<NewsDb['batch']>>;
  try {
    // Both statements test the item inside the batch: if another withdrawal
    // landed after the read above, nothing is charged and nothing changes.
    receipts = await db.batch([
      db.prepare(`INSERT INTO news_budget (period, used) SELECT ?1, 1 WHERE EXISTS (SELECT 1 FROM news_item WHERE id = ?2 AND status = 'published')
        ON CONFLICT (period) DO UPDATE SET used = used + 1`).bind(p.withdraw, id),
      db.prepare(`UPDATE news_item SET status = 'withdrawn', withdraw_reason = ?2, updated_at = ?3, revision = revision + 1
        WHERE id = ?1 AND status = 'published' RETURNING id`).bind(id, reason, iso(now.getTime())),
    ]);
  } catch (error) {
    if (!/CHECK constraint/i.test(String((error as Error)?.message ?? error))) throw error;
    throw new ToolError([`budget: 10 withdrawals per day used; retry after ${p.nextDay}`]);
  }
  if (!Array.isArray(receipts[1]?.results) || receipts[1].results.length !== 1) throw new ToolError([`id: no published item ${id}`]);
  return { action: 'withdrawn', id };
}

/** Live streams of a saved team's members (?1, a JSON array of slugs) that the instant reviewer should look at again. */
const RECHECK_STREAMS = 3;
/** A stream asked about this recently is not asked again: each recheck is a paid review (the reviewer's daily cap). */
const RECHECK_COOLDOWN_MINUTES = 30;
/**
 * Queues an instant-reviewer recheck (scripts/d1-migration/review-recheck-schema.mjs) for each live, visible stream of
 * an active, approved member, at most RECHECK_STREAMS, leaving out streams asked about within the cooldown before the
 * limit applies (so they never take a place another stream could use), never-asked and longest-ago-asked streams
 * first (GPT Pro round 1 of #1681). The conflict guard repeats the cooldown for a request queued meanwhile. The time
 * is D1's clock, as the reviewer reads it. Runs through the slug and (channel, status) indexes and the recheck table's
 * key: a few rows a save.
 */
export const ROSTER_RECHECK_SQL = `INSERT INTO app_review_recheck (stream_id, requested_at, reason)
  SELECT s.id, strftime('%Y-%m-%dT%H:%M:%f', 'now'), ?2
  FROM public__channel c INDEXED BY public__channel_slug_idx
  CROSS JOIN public__stream s INDEXED BY public__stream_channel_status_idx ON s.channel_id = c.id AND s.status = 'live'
  LEFT JOIN app_review_recheck r ON r.stream_id = s.id
  WHERE c.slug IN (SELECT value FROM json_each(?1)) AND c.is_active = 1 AND c.review_status = 'approved' AND s.is_hidden = 0
    AND (r.stream_id IS NULL OR r.requested_at < strftime('%Y-%m-%dT%H:%M:%f', 'now', '-${RECHECK_COOLDOWN_MINUTES} minutes'))
  ORDER BY r.requested_at IS NOT NULL, r.requested_at, s.id LIMIT ${RECHECK_STREAMS}
  ON CONFLICT (stream_id) DO UPDATE SET requested_at = excluded.requested_at, reason = excluded.reason
    WHERE app_review_recheck.requested_at < strftime('%Y-%m-%dT%H:%M:%f', 'now', '-${RECHECK_COOLDOWN_MINUTES} minutes')
  RETURNING stream_id`;

/** Images of the source post kept as roster sources (the writer keeps five sources: the post and four). */
const ROSTER_IMAGES = 4;
const ROSTER_FIELDS = new Set(['tag', 'team', 'tier', 'aliases', 'members', 'source']);
const oneLine = (v: unknown) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : null);

/**
 * news_roster: one tournament team read on X, saved where the collaborator reviewer looks (APP_DB
 * app_tournament_roster, through the same writer as the daily reviewer's review_tournament_roster).
 *
 * ぶいすぽGG APEX vol.2's teams were posted only as an image (2026-11-19). Grok read the post, but a news item keeps
 * only VSPO slugs, and the daily reviewer cannot read X, so three POVs of the 11/22 scrim went live with no teammates.
 *
 * Guards: a team must include an active VSPO member (the table holds 500 teams and is the reviewer's evidence); the
 * post must exist on X (oEmbed), be at most 30 days old, and be by @Vspo77, @VSPO_EN or a member's own account (its
 * real author, which replaces the URL's handle); its images (or the quoted post's picture) are kept as sources. The
 * author check bounds where a roster may come from, not what it says: the members are the routine's reading, which
 * nobody here verifies, so the instant reviewer treats a roster citing an X post as unverified and its participation
 * check reads these pictures itself, and the daily reviewer audits these rosters. Only a new or changed team queues
 * rechecks.
 */
async function newsRoster(env: NewsMcpEnv, deps: NewsMcpDeps, roster: PublishRoster, now: Date, args: Record<string, unknown>) {
  const errors: string[] = [];
  for (const key of Object.keys(args)) if (!ROSTER_FIELDS.has(key)) errors.push(`${key}: unknown field`);
  const tag = typeof args.tag === 'string' && /^[a-z0-9-]{1,32}$/.test(args.tag) ? args.tag : null;
  if (!tag) errors.push('tag: lowercase letters, digits and hyphens, at most 32');
  const team = oneLine(args.team);
  if (!team || team.length > 80) errors.push('team: 1 to 80 characters');
  const tier = args.tier === undefined || args.tier === null ? '' : oneLine(args.tier);
  if (tier === null || tier.length > 24) errors.push('tier: at most 24 characters');
  const rawAliases = args.aliases === undefined || args.aliases === null ? [] : args.aliases;
  const aliases = Array.isArray(rawAliases) ? rawAliases.map(oneLine) : null;
  if (!aliases || aliases.length > 8 || aliases.some((a) => !a || a.length > 40) || new Set(aliases.map((a) => foldRosterText(a ?? ''))).size !== aliases.length) {
    errors.push('aliases: at most 8, each 1 to 40 characters, no duplicates');
  }
  const members = Array.isArray(args.members)
    ? args.members.map((m) => {
      const entry = typeof m === 'string' ? { name: m } : m;
      if (!entry || typeof entry !== 'object' || Object.keys(entry).some((k) => k !== 'name' && k !== 'role')) return null;
      const { name, role = '' } = entry as { name?: unknown; role?: unknown };
      return { name: oneLine(name), role: oneLine(role) };
    })
    : null;
  if (!members || members.length < 1 || members.length > 8
    || members.some((m) => !m || !m.name || m.name.length > 60 || m.role === null || m.role.length > 16)
    || new Set(members.map((m) => foldRosterText(m?.name ?? ''))).size !== members.length) {
    errors.push('members: 1 to 8, each a name of at most 60 characters and a role of at most 16, no duplicates');
  }
  const match = typeof args.source === 'string' && args.source.length <= 300 ? POST_URL.exec(args.source.trim()) : null;
  if (!match) errors.push('source: an X post URL (https://x.com/<handle>/status/<id>)');
  else {
    const at = Date.parse(snowflakeTime(match[2]!));
    if (at > now.getTime() + 5 * 60_000) errors.push('source: post time is in the future');
    else if (at < now.getTime() - NEW_SOURCE_MAX_AGE_DAYS * DAY_MS) errors.push(`source: post is older than ${NEW_SOURCE_MAX_AGE_DAYS} days`);
  }
  if (errors.length) throw new ToolError(errors);
  const team_ = team!, tier_ = tier!, list = members as { name: string; role: string }[];

  // The team's VSPO members, by any roster name after the writer's folding.
  const bySlug = new Map<string, string>();
  for (const m of roster) for (const n of [...m.names, m.ja]) if (n) bySlug.set(foldRosterText(n), m.slug);
  const vspo = [...new Set(list.map((m) => bySlug.get(foldRosterText(m.name))).filter((s): s is string => !!s))];
  if (!vspo.length) throw new ToolError(['members: no VSPO member from the news_context roster; save only teams with a member']);
  const app = env.APP_DB;
  if (!app) throw new ToolError(['roster store: unavailable; retry next run']);

  const [, handle, statusId] = match as unknown as [string, string, string];
  let author: string | null;
  try {
    author = await deps.postAuthor(handle, statusId);
  } catch {
    throw new ToolError(['source: X could not confirm the post now; retry next run']);
  }
  if (!author) throw new ToolError(['source: X says this post does not exist']);
  // A saved roster is strong evidence for the reviewer, so only VSPO's and the members' own accounts may supply one:
  // never a stranger's post, even if the routine is misled. A member's own post about her team is enough for that team.
  if (!officialHandles(roster).has(author.toLowerCase())) {
    throw new ToolError([`source: the post must be by @Vspo77, @VSPO_EN or a VSPO member's own account, not @${author}; use the member's own post about her team`]);
  }
  const post = `https://x.com/${author}/status/${statusId}`;
  const warnings: string[] = [];
  let images: string[] = [];
  if (deps.postMedia) {
    try {
      // The post's own images, else the picture of the post it quotes (a member quoting the organiser's list).
      const media = await deps.postMedia(statusId);
      images = (media?.media.length ? media.media : media?.image ? [media.image] : []).filter((u) => u.length <= 300).slice(0, ROSTER_IMAGES);
    } catch {
      warnings.push("images: X could not show the post's images now; the team is saved from the post alone");
    }
  }
  const sources = [post, ...images];
  let write: Awaited<ReturnType<typeof editD1TournamentRoster>>;
  try {
    write = await editD1TournamentRoster(app as unknown as Parameters<typeof editD1TournamentRoster>[0], {
      action: 'upsert', tag: tag!, team: team_, tier: tier_, reason: 'news_roster', aliases: aliases as string[], members: list, sources,
    });
  } catch (error) {
    // A failed or unacknowledged batch (D1 reset or overload): the save is idempotent, so the next run sends it again
    // and the routine keeps the post unpublished meanwhile (GPT Pro round 1 of #1681).
    console.warn(`news_roster: roster write failed for ${tag}: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`);
    throw new ToolError(['roster store: the write failed; retry next run']);
  }
  if (write.status === 'roster_limit') throw new ToolError([`roster store: full (${TOURNAMENT_ROSTER_LIMIT} teams); an existing team can still be updated`]);
  if (write.status !== 'applied' && write.status !== 'unchanged') throw new ToolError(['roster: refused by the roster store']);
  let rechecks = 0;
  if (write.status === 'applied') {
    const reason = `news_roster: team ${team_}${tier_ ? ' ' + tier_ : ''} of ${tag} was saved from ${post} and lists this host; look up the roster and link the teammates.`;
    try {
      rechecks = (await rows<{ stream_id: string }>(app, ROSTER_RECHECK_SQL, JSON.stringify(vspo), reason.slice(0, 400))).length;
    } catch {
      warnings.push('rechecks: could not be queued; the reviewer reads the roster when the members next go live');
    }
  }
  return {
    action: write.status === 'applied' ? 'saved' : 'unchanged', tag, team: team_, tier: tier_, vspo_members: vspo, sources, rechecks,
    ...(warnings.length ? { warnings } : {}),
  };
}

// Resolved rosters only: a pending promise must not cross Workers request contexts.
let rosterMemo: { at: number; value: PublishRoster } | undefined;

/** Active, approved members with an X handle; `appRoster` runs it against APP_DB. */
export const APP_ROSTER_SQL = `SELECT slug, display_name AS displayName, x_handle AS xHandle, sub_x_handle AS subXHandle, json(aliases) AS aliases
  FROM public__channel WHERE is_active = 1 AND review_status = 'approved' AND x_handle IS NOT NULL ORDER BY slug LIMIT 80`;

/** Members and their X handles from the app database, cached ten minutes per isolate. Throws when unavailable. */
async function appRoster(env: NewsMcpEnv): Promise<PublishRoster> {
  const db = env.APP_DB;
  if (!db) throw new Error('APP_DB binding missing');
  if (rosterMemo && Date.now() - rosterMemo.at < 600_000) return rosterMemo.value;
  const list = await rows<{ slug: string; displayName: string; xHandle: string | null; subXHandle: string | null; aliases: string | null }>(db, APP_ROSTER_SQL);
  const value = list.map((c) => {
    let aliases: string[] = [];
    try { aliases = JSON.parse(c.aliases ?? '[]'); } catch { /* malformed aliases add no names */ }
    return {
      slug: c.slug,
      names: [...new Set([...aliases.filter((a) => typeof a === 'string'), c.displayName, titleCase(c.slug)])],
      ja: japaneseName(c.displayName, aliases),
      xHandles: [c.xHandle, c.subXHandle].filter((h): h is string => !!h),
    };
  });
  rosterMemo = { at: Date.now(), value };
  return value;
}

/** The author handle in an oEmbed answer for exactly this post; throws on anything else. */
export function oembedAuthorFrom(body: unknown, statusId: string): string {
  const answer = (body && typeof body === 'object' ? body : {}) as { author_url?: unknown; url?: unknown };
  if (typeof answer.url !== 'string' || !answer.url.endsWith(`/status/${statusId}`)) throw new Error('oEmbed returned another post');
  const author = /^https:\/\/(?:twitter|x)\.com\/([A-Za-z0-9_]{1,15})\/?$/.exec(typeof answer.author_url === 'string' ? answer.author_url : '')?.[1];
  if (!author) throw new Error('oEmbed author missing');
  return author;
}

/** X's public oEmbed: confirms the post exists and names its author. Costs no X API quota. */
async function oembedAuthor(handle: string, statusId: string): Promise<string | null> {
  const target = `https://x.com/${handle}/status/${statusId}`;
  const response = await fetch(`https://publish.twitter.com/oembed?omit_script=1&dnt=true&url=${encodeURIComponent(target)}`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(4000),
  });
  if (response.status === 404 || response.status === 403) return null;
  if (!response.ok) throw new Error(`oEmbed ${response.status}`);
  return oembedAuthorFrom(await response.json(), statusId);
}

/**
 * The same model on Vertex AI, in the gemini-tts project: the billing account's GCP credit pays for
 * Vertex calls but not for the Gemini API, whose prepay ran out on 2026-10-24.
 */
const VERTEX_REVIEW_URL = `https://aiplatform.googleapis.com/v1/projects/gen-lang-client-0413148215/locations/global/publishers/google/models/${REVIEW_MODEL}:generateContent`;

/** Gemini's answer for one draft, as JSON; the caller checks it against the publish rules. */
async function geminiReview(env: NewsMcpEnv, draft: WordingDraft): Promise<unknown> {
  const key = env.VERTEX_API_KEY || env.GEMINI_API_KEY;
  if (!key) throw new Error('GEMINI_API_KEY missing');
  const url = env.VERTEX_API_KEY ? VERTEX_REVIEW_URL : `https://generativelanguage.googleapis.com/v1beta/models/${REVIEW_MODEL}:generateContent`;
  const response = await fetch(url, {
    method: 'POST',
    // The key travels only in this header, never in a URL.
    headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
    body: JSON.stringify(reviewRequest(draft)),
    signal: AbortSignal.timeout(45_000),
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error(`Gemini ${response.status}`);
  }
  return answerOf(await response.json());
}

/**
 * A linked store, event or ticket page's preview image. Reads only the start of the page and
 * follows at most two redirects, all on the page's own host; a missing page has no image.
 */
export async function readLinkPageImage(link: string): Promise<string | null> {
  const host = new URL(link).host;
  let target = link;
  for (let hop = 0; hop <= 2; hop++) {
    // An honest bot User-Agent: the store refuses requests without one.
    const response = await fetch(target, {
      redirect: 'manual',
      headers: { accept: 'text/html', 'user-agent': BOT_USER_AGENT },
      signal: AbortSignal.timeout(4000),
    });
    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel().catch(() => {});
      const next = new URL(response.headers.get('location') ?? '', target);
      if (next.protocol !== 'https:' || next.host !== host) return null;
      target = next.href;
      continue;
    }
    if (response.status === 404 || response.status === 410) {
      void response.body?.cancel().catch(() => {});
      return null;
    }
    // The status says why the site refused, for the routine's reply.
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new LinkStatusError(response.status);
    }
    if (!response.body) throw new Error('linked page without a body');
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (size < LINK_HEAD_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      // Keep no more than the bytes that are parsed.
      const part = value.subarray(0, LINK_HEAD_BYTES - size);
      chunks.push(part);
      size += part.byteLength;
    }
    void reader.cancel().catch(() => {});
    const head = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      head.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return linkImageFrom(new TextDecoder().decode(head), link);
  }
  return null;
}

/** The body, or why it was refused: past `limit` bytes, or not finished by the deadline. Reading stops there. */
async function readCapped(request: Request, limit: number, deadlineMs: number): Promise<Uint8Array | 'too_large' | 'timeout'> {
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  // A cancelled read resolves as done, so the deadline is recorded before
  // cancelling and checked before anything read so far is used.
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void reader.cancel().catch(() => {});
  }, deadlineMs);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (timedOut) return 'timeout';
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => {});
        return 'too_large';
      }
      chunks.push(value);
    }
  } catch {
    return timedOut ? 'timeout' : 'too_large';
  } finally {
    clearTimeout(timer);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

const defaultDeps: NewsMcpDeps = { now: () => new Date(), postAuthor: oembedAuthor, postMedia: (id) => readPostMedia(id), roster: appRoster };

export async function handleNewsMcp(request: Request, env: NewsMcpEnv, deps: NewsMcpDeps = defaultDeps): Promise<Response> {
  // Throttle per client before any secret comparison: token guesses and floods
  // stop at the limiter, and Grok's ~10 requests a run stay far below it.
  if (env.NEWS_MCP_RATE_LIMITER) {
    const client = request.headers.get('cf-connecting-ip') ?? 'unknown';
    if (!(await env.NEWS_MCP_RATE_LIMITER.limit({ key: `ip:${client}` })).success) {
      return json(429, { error: 'rate_limited' }, { 'retry-after': '60' });
    }
  }
  const token = env.NEWS_MCP_TOKEN;
  if (!env.NEWS_DB || !token || token.length < 32) return json(503, { error: 'news_writer_disabled' });
  if (!(await sameSecret(request.headers.get('authorization') ?? '', `Bearer ${token}`))) return json(401, { error: 'unauthorized' });
  // Grok is a server client with no Origin; no browser may call this.
  if (request.headers.get('origin')) return json(403, { error: 'origin_not_allowed' });
  if (request.method !== 'POST') return json(405, undefined, { allow: 'POST' });
  const version = request.headers.get('mcp-protocol-version');
  if (version && !PROTOCOLS.includes(version)) return json(400, { error: 'unsupported_protocol' });
  if (!(request.headers.get('content-type') ?? '').startsWith('application/json')) return json(415);
  if (Number(request.headers.get('content-length')) > BODY_LIMIT) return json(413);
  const body = await readCapped(request, BODY_LIMIT, deps.bodyDeadlineMs ?? BODY_DEADLINE_MS);
  if (body === 'too_large') return json(413);
  if (body === 'timeout') return json(408, { error: 'body_timeout' });
  let message: Record<string, unknown>;
  try {
    message = JSON.parse(new TextDecoder().decode(body));
    if (!message || Array.isArray(message) || message.jsonrpc !== '2.0') throw new Error('invalid');
  } catch {
    return json(400, { error: 'invalid_request' });
  }
  const id = message.id;
  if (id === undefined) {
    return String(message.method).startsWith('notifications/') ? json(202) : json(400, { error: 'invalid_notification' });
  }
  if (typeof id !== 'number' && (typeof id !== 'string' || id.length > 100)) return json(400);
  const reply = (result: unknown) => json(200, { jsonrpc: '2.0', id, result });
  const failure = (code: number, text: string) => json(200, { jsonrpc: '2.0', id, error: { code, message: text } });

  if (message.method === 'initialize') {
    const requested = (message.params as { protocolVersion?: string } | undefined)?.protocolVersion;
    return reply({
      protocolVersion: requested && PROTOCOLS.includes(requested) ? requested : '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'vspodex-news', version: '1.0.0' },
    });
  }
  if (message.method === 'ping') return reply({});
  if (message.method === 'tools/list') return reply({ tools: TOOLS });
  if (message.method !== 'tools/call') return failure(-32601, 'Method not found');

  const params = message.params as { name?: string; arguments?: unknown } | undefined;
  const args = params?.arguments ?? {};
  if (!args || typeof args !== 'object' || Array.isArray(args)) return failure(-32602, 'arguments must be an object');
  const now = deps.now();
  const result = (value: unknown, isError = false) => {
    const text = JSON.stringify(value);
    if (utf8.encode(text).byteLength > RESPONSE_LIMIT) return reply({ isError: true, content: [{ type: 'text', text: '{"errors":["response too large; lower limit"]}' }] });
    return reply({ ...(isError ? { isError: true } : {}), content: [{ type: 'text', text }] });
  };
  try {
    const roster = () => deps.roster(env);
    if (params?.name === 'news_context') {
      return result(await newsContext(env.NEWS_DB, await roster().catch(() => null), now, args as Record<string, unknown>, !!deps.postMedia));
    }
    if (params?.name === 'news_publish') {
      // Members and official accounts come from the roster: without it, nothing is published.
      const list = await roster().catch(() => null);
      if (!list) throw new ToolError(['roster: unavailable; retry next run']);
      return result(await newsPublish(env.NEWS_DB, env, deps, list, now, args));
    }
    if (params?.name === 'news_withdraw') return result(await newsWithdraw(env.NEWS_DB, now, args as Record<string, unknown>));
    if (params?.name === 'news_retry_image') return result(await newsRetryImage(env.NEWS_DB, deps, args as Record<string, unknown>));
    if (params?.name === 'news_roster') {
      // A team is saved only with a VSPO member, so the roster comes first.
      const list = await roster().catch(() => null);
      if (!list) throw new ToolError(['roster: unavailable; retry next run']);
      return result(await newsRoster(env, deps, list, now, args as Record<string, unknown>));
    }
    return failure(-32602, 'Unknown tool; see tools/list');
  } catch (error) {
    if (error instanceof ToolError) return result({ errors: error.errors }, true);
    // No SQL or binding detail leaves the endpoint.
    return result({ errors: ['news_writer_error; check news_context before retrying'] }, true);
  }
}
