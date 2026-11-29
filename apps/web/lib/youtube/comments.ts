import { readYouTubeJson, admissionStartedAt, admissionClock, assertYouTubeTransportHealthy, failYouTubeTransport } from '@tsukimi/platform';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { YouTubeDispatchAuthorization } from '@tsukimi/platform';
import type { CommentsPage, YouTubeComment } from './comments-types';

export const COMMENTS_MAX_BYTES = 96 * 1024;
export const COMMENTS_PAGE_SIZE = 50;
// Raw provider body, before the parser truncates text to fit COMMENTS_MAX_BYTES.
// An operational budget, not a proven maximum: 50 comments with two literal
// 10,000-character Japanese text copies each serialize to ~3.0 MB, but JSON
// \uXXXX escaping or expanded display text could exceed it. A larger body is
// rejected and held as a deterministic failure (see createCommentsCache).
export const COMMENTS_PROVIDER_MAX_BYTES = 4 * 1024 * 1024;

/** A deterministic provider failure: the same page will not fit on a retry. */
export class CommentsResponseTooLargeError extends Error {
  constructor() { super('YouTube comments response exceeds provider byte limit'); this.name = 'CommentsResponseTooLargeError'; }
}
export const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const id = z.string().regex(/^[A-Za-z0-9_.-]{1,200}$/);
const cursorSchema = z.object({
  video: z.string().regex(VIDEO_ID), order: z.enum(['relevance', 'time']),
  parent: id.optional(), token: z.string().max(1024).optional(),
  page: z.number().int().min(1).max(3), expires: z.number().int(),
}).strict();
export type CommentsQuery = Omit<z.infer<typeof cursorSchema>, 'expires'>;

function signature(body: string, key: string) {
  return createHmac('sha256', key).update('youtube-comments-v1:' + body).digest('base64url');
}
export function signCommentsCursor(query: CommentsQuery, key: string, now = Date.now()) {
  const body = Buffer.from(JSON.stringify({ ...query, expires: now + 86400_000 })).toString('base64url');
  return body + '.' + signature(body, key);
}
export function parseCommentsQuery(video: string, params: URLSearchParams, key: string, now = Date.now()): CommentsQuery {
  if (!VIDEO_ID.test(video) || [...params.keys()].some(k => k !== 'order' && k !== 'cursor')) throw new Error('Invalid query');
  if (params.getAll('order').length > 1 || params.getAll('cursor').length > 1) throw new Error('Repeated query');
  const order = params.get('order') ?? 'relevance';
  if (order !== 'time' && order !== 'relevance') throw new Error('Invalid order');
  const cursor = params.get('cursor');
  if (!cursor) return { video, order, page: 1 };
  if (cursor.length > 2400) throw new Error('Invalid cursor');
  const [body, mac, extra] = cursor.split('.');
  if (!body || !mac || extra !== undefined || !/^[A-Za-z0-9_-]+$/.test(body)) throw new Error('Invalid cursor');
  const expected = signature(body, key);
  if (mac.length !== expected.length || !timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) throw new Error('Invalid signature');
  const parsed = cursorSchema.parse(JSON.parse(Buffer.from(body, 'base64url').toString('utf8')));
  if (parsed.video !== video || parsed.order !== order || parsed.expires <= now || (parsed.parent && parsed.page > 2)) throw new Error('Expired or mismatched cursor');
  return { video, order, page: parsed.page,
    ...(parsed.parent ? { parent: parsed.parent } : {}),
    ...(parsed.token ? { token: parsed.token } : {}),
  };
}

const snippet = z.object({
  authorDisplayName: z.string().max(1000), authorProfileImageUrl: z.string().max(2048).optional(),
  textDisplay: z.string().max(20000), publishedAt: z.string().datetime(),
  updatedAt: z.string().datetime().optional(), likeCount: z.number().int().nonnegative(),
  parentId: id.optional(),
});
const comment = z.object({ id, snippet });
const threads = z.object({ nextPageToken: z.string().max(1024).optional(), items: z.array(z.object({
  snippet: z.object({ videoId: z.string(), topLevelComment: comment, totalReplyCount: z.number().int().nonnegative() }),
})).max(COMMENTS_PAGE_SIZE) });
const replies = z.object({ nextPageToken: z.string().max(1024).optional(), items: z.array(comment).max(COMMENTS_PAGE_SIZE) });

function avatar(value?: string): string | null {
  if (!value || value.length > 512) return null;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password && !u.port
      && ['yt3.ggpht.com', 'yt3.googleusercontent.com'].includes(u.hostname) ? u.href : null;
  } catch { return null; }
}
export function parseCommentsResponse(raw: unknown, query: CommentsQuery, key: string): CommentsPage {
  const parsed = query.parent ? replies.parse(raw) : threads.parse(raw);
  const comments: YouTubeComment[] = parsed.items.map(item => {
    const thread = 'topLevelComment' in item.snippet ? item.snippet : null;
    const c = thread ? thread.topLevelComment : item as z.infer<typeof comment>;
    if (thread ? thread.videoId !== query.video : c.snippet.parentId !== query.parent) throw new Error('Mismatched comments');
    const text = [...c.snippet.textDisplay].slice(0, 1000).join('');
    const replyCount = thread?.totalReplyCount ?? 0;
    return {
      id: c.id, author: [...c.snippet.authorDisplayName].slice(0, 100).join(''),
      avatar: avatar(c.snippet.authorProfileImageUrl), text,
      truncated: text !== c.snippet.textDisplay, publishedAt: c.snippet.publishedAt,
      edited: Boolean(c.snippet.updatedAt && c.snippet.updatedAt !== c.snippet.publishedAt),
      likes: c.snippet.likeCount, replyCount,
      ...(replyCount ? { repliesCursor: signCommentsCursor({ video: query.video, order: query.order, parent: c.id, page: 1 }, key) } : {}),
    };
  });
  const maxPages = query.parent ? 2 : 3;
  const page: CommentsPage = { state: 'ok', comments,
    ...(parsed.nextPageToken && query.page < maxPages ? {
      nextCursor: signCommentsCursor({ ...query, token: parsed.nextPageToken, page: query.page + 1 }, key),
    } : {}),
  };
  // Preserve all returned IDs and counts; visibly truncate unusually long text.
  for (let length = 500; Buffer.byteLength(JSON.stringify(page)) > COMMENTS_MAX_BYTES && length >= 31; length = Math.floor(length / 2)) {
    for (const c of comments) {
      const shorter = [...c.text].slice(0, length).join('');
      c.truncated ||= shorter !== c.text;
      c.text = shorter;
    }
  }
  if (Buffer.byteLength(JSON.stringify(page)) > COMMENTS_MAX_BYTES) throw new Error('Comment payload too large');
  return page;
}

export async function fetchCommentsPage(query: CommentsQuery, key: string, request = fetch, authorization?: YouTubeDispatchAuthorization): Promise<CommentsPage> {
  const url = new URL('https://www.googleapis.com/youtube/v3/' + (query.parent ? 'comments' : 'commentThreads'));
  url.search = new URLSearchParams({ key, part: 'snippet', textFormat: 'plainText', maxResults: String(COMMENTS_PAGE_SIZE), prettyPrint: 'false',
    ...(query.parent ? { parentId: query.parent } : { videoId: query.video, order: query.order }),
    ...(query.token ? { pageToken: query.token } : {}),
  }).toString();
  assertYouTubeTransportHealthy();
  const started=admissionStartedAt();
  const signal=AbortSignal.timeout(5000);
  // The database already charged this one attempt; do not use the quota listener.
  if (!authorization && request === fetch) throw new Error('Comments admission required');
  authorization?.consume('ordinary', key.slice(-6));
  let response: Response;
  let raw: unknown;
  try {
    response = await request(url, { cache: 'no-store', signal });
    raw = await readYouTubeJson(response,signal,COMMENTS_PROVIDER_MAX_BYTES).catch((err: unknown) => {
      throw err instanceof Error && err.message === 'YouTube response exceeds byte limit' ? new CommentsResponseTooLargeError() : err;
    });
  } finally {
    const wall=admissionClock.wall()-started.wall,mono=admissionClock.monotonic()-started.monotonic;
    if (wall<0 || mono<0 || Math.abs(wall-mono)>5000 || Math.max(wall,mono)>10000) failYouTubeTransport('comments clock/lifetime discontinuity');
    if (Math.max(wall,mono)>=5000) throw new Error('Comments request expired');
  }
  if (!response.ok) {
    const error = z.object({ error: z.object({ errors: z.array(z.object({ reason: z.string() })) }) }).safeParse(raw);
    const reasons = error.success ? error.data.error.errors.map(e => e.reason) : [];
    return { state: reasons.includes('commentsDisabled') ? 'disabled'
      : reasons.some(r => ['quotaExceeded', 'dailyLimitExceeded', 'rateLimitExceeded'].includes(r)) ? 'limited' : 'unavailable', comments: [] };
  }
  return parseCommentsResponse(raw, query, key);
}

/** Completed values only; duplicate in-flight requests return a short busy state.
 * No request-owned promise is shared between Vercel invocation lifetimes. */
export function createCommentsCache(load: (query: CommentsQuery) => Promise<CommentsPage>, now = Date.now) {
  const values = new Map<string, { until: number; page: CommentsPage }>();
  const pending = new Set<string>();
  return async (query: CommentsQuery): Promise<CommentsPage> => {
    const key = JSON.stringify([query.video, query.order, query.parent ?? '', query.token ?? '', query.page]);
    const hit = values.get(key);
    if (hit && hit.until > now()) return hit.page;
    values.delete(key);
    if (pending.has(key) || pending.size >= 4) return { state: 'limited', comments: [] };
    pending.add(key);
    try {
      let deterministic = false;
      const page = await load(query).catch((err: unknown): CommentsPage => {
        deterministic = err instanceof CommentsResponseTooLargeError;
        return { state: 'unavailable', comments: [] };
      });
      if (Buffer.byteLength(JSON.stringify(page)) > COMMENTS_MAX_BYTES) throw new Error('Cache value too large');
      if (values.size >= 32) values.delete(values.keys().next().value!);
      // An oversized page already spent its unit and would fail identically, so
      // hold it as long as a completed page rather than re-spending each minute.
      const long = deterministic || page.state === 'ok' || page.state === 'disabled';
      values.set(key, { page, until: now() + (long ? 900_000 : 60_000) });
      return page;
    } finally { pending.delete(key); }
  };
}
