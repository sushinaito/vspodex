import { describe, expect, it, vi } from 'vitest';
import { COMMENTS_MAX_BYTES, COMMENTS_PAGE_SIZE, COMMENTS_PROVIDER_MAX_BYTES, CommentsResponseTooLargeError, createCommentsCache, fetchCommentsPage, parseCommentsQuery, parseCommentsResponse, signCommentsCursor } from './comments';

const query = { video: 'abcdefghijk', order: 'relevance' as const, page: 1 };
const key = 'test-key-only';
const item = (id = 'comment_1') => ({ id, snippet: {
  authorDisplayName: '<script>author</script>', textDisplay: '<img src=x onerror=alert(1)>\n日本語',
  publishedAt: '2026-09-18T00:00:00Z', updatedAt: '2026-09-18T01:00:00Z', likeCount: 3,
  authorProfileImageUrl: 'https://attacker.invalid/image',
} });
const thread = (id?: string) => ({ snippet: { videoId: query.video, topLevelComment: item(id), totalReplyCount: 2 } });

describe('bounded YouTube comments', () => {
  it('binds cursors to the video/order, limits depth and rejects tampering/expiry before I/O', () => {
    const cursor = signCommentsCursor({ ...query, parent: 'comment_1', page: 2, token: 'opaque' }, key, 1000);
    const params = new URLSearchParams({ cursor });
    expect(parseCommentsQuery(query.video, params, key, 2000)).toMatchObject({ parent: 'comment_1', page: 2 });
    expect(() => parseCommentsQuery('other-video', params, key, 2000)).toThrow();
    expect(() => parseCommentsQuery(query.video, new URLSearchParams({ cursor, order: 'time' }), key, 2000)).toThrow();
    expect(() => parseCommentsQuery(query.video, params, 'wrong-key', 2000)).toThrow();
    expect(() => parseCommentsQuery(query.video, params, key, 86402_000)).toThrow();
    expect(() => parseCommentsQuery(query.video, new URLSearchParams('parent=anything'), key)).toThrow();
    expect(() => parseCommentsQuery(query.video, new URLSearchParams('order=time&order=time'), key)).toThrow();
    expect(() => parseCommentsQuery(query.video, new URLSearchParams({ cursor: signCommentsCursor({ ...query, parent: 'comment_1', page: 3 }, key) }), key)).toThrow();
  });
  it('keeps text as text, excludes unapproved avatars and issues validated reply cursors', () => {
    const result = parseCommentsResponse({ items: [thread()], nextPageToken: 'next' }, query, key);
    expect(result.comments[0]).toMatchObject({ text: item().snippet.textDisplay, avatar: null, edited: true, likes: 3 });
    expect(parseCommentsQuery(query.video, new URLSearchParams({ cursor: result.comments[0]!.repliesCursor! }), key).parent).toBe('comment_1');
    expect(parseCommentsResponse({ items: [], nextPageToken: 'next' }, { ...query, page: 3 }, key).nextCursor).toBeUndefined();
    expect(() => parseCommentsResponse({ items: [{ snippet: { ...thread().snippet, videoId: 'other' } }] }, query, key)).toThrow();
    expect(() => parseCommentsResponse({ items: [item()] }, { ...query, parent: 'comment_1' }, key)).toThrow();
  });
  it('bounds unicode payloads without discarding IDs or counts', () => {
    const items = Array.from({ length: COMMENTS_PAGE_SIZE }, (_, i) => {
      const t = thread('c' + i); t.snippet.topLevelComment.snippet.textDisplay = '😀'.repeat(9000); return t;
    });
    const result = parseCommentsResponse({ items, nextPageToken: 'x'.repeat(1024) }, query, key);
    expect(result.comments).toHaveLength(50);
    expect(result.comments.every(c => c.truncated && c.replyCount === 2 && !c.text.includes('\uFFFD'))).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(COMMENTS_MAX_BYTES);
    expect(() => parseCommentsResponse({ items: [...items, thread('extra')] }, query, key)).toThrow();
    const replyItems = Array.from({ length: COMMENTS_PAGE_SIZE }, (_, i) => ({
      ...item('reply_' + i), snippet: { ...item().snippet, parentId: 'comment_1' },
    }));
    expect(parseCommentsResponse({ items: replyItems }, { ...query, parent: 'comment_1' }, key).comments).toHaveLength(50);
  });
  it('makes one plain-text request, maps comments-disabled and never retries a failed call', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ error: { errors: [{ reason: 'commentsDisabled' }] } }, { status: 403 }));
    expect(await fetchCommentsPage(query, key, fetcher)).toEqual({ state: 'disabled', comments: [] });
    const url = new URL(String(fetcher.mock.calls[0]![0]));
    expect(url.searchParams.get('textFormat')).toBe('plainText');
    expect(url.searchParams.get('maxResults')).toBe('50');
    expect(url.searchParams.get('prettyPrint')).toBe('false');
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expect(fetchCommentsPage(query, key, vi.fn(async () => new Response('x'.repeat(COMMENTS_PROVIDER_MAX_BYTES + 1)))))
      .rejects.toBeInstanceOf(CommentsResponseTooLargeError);
  });
  it('fetches a full 50-item page of long Japanese comments larger than the old 256 KiB reader limit', async () => {
    // Provider-shaped: both text copies at 10,000 characters for the first
    // items, typical-length text for the rest.
    const items = Array.from({ length: COMMENTS_PAGE_SIZE }, (_, i) => {
      const t = thread('c' + i);
      const long = i < 8 ? '日本語のタイムスタンプ 1:23 '.repeat(625).slice(0, 10_000) : '0:42 いいね\n'.repeat(40);
      Object.assign(t.snippet.topLevelComment.snippet, { textDisplay: long, textOriginal: long,
        authorChannelUrl: 'http://www.youtube.com/@author' + i, authorChannelId: { value: 'UC' + 'x'.repeat(22) },
        canRate: true, viewerRating: 'none', channelId: 'UC' + 'y'.repeat(22), videoId: query.video });
      return { kind: 'youtube#commentThread', etag: 'e'.repeat(27), id: 'c' + i, ...t };
    });
    const body = JSON.stringify({ kind: 'youtube#commentThreadListResponse', nextPageToken: 'next', items });
    expect(Buffer.byteLength(body)).toBeGreaterThan(256 * 1024);
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(COMMENTS_PROVIDER_MAX_BYTES);
    const result = await fetchCommentsPage(query, key, vi.fn(async () => new Response(body)));
    expect(result.state).toBe('ok');
    expect(result.comments.map(c => c.id)).toEqual(items.map(i => i.id));
    expect(result.comments.every(c => c.replyCount === 2)).toBe(true);
    expect(result.nextCursor).toBeTruthy();
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(COMMENTS_MAX_BYTES);
  });
  it('treats 4 MiB as an operational budget: a maximal literal page fits, an escape-heavy one is rejected', async () => {
    const maximal = (i: number) => {
      const t = thread('m' + i);
      const text = '日'.repeat(10_000);
      Object.assign(t.snippet.topLevelComment.snippet, { textDisplay: text, textOriginal: text });
      return { kind: 'youtube#commentThread', id: 'm' + i, ...t };
    };
    const literal = JSON.stringify({ items: Array.from({ length: COMMENTS_PAGE_SIZE }, (_, i) => maximal(i)) });
    expect(Buffer.byteLength(literal)).toBeGreaterThan(3_000_000);
    expect(Buffer.byteLength(literal)).toBeLessThanOrEqual(COMMENTS_PROVIDER_MAX_BYTES);
    const fits = await fetchCommentsPage(query, key, vi.fn(async () => new Response(literal)));
    expect(fits.comments).toHaveLength(COMMENTS_PAGE_SIZE);
    // The same values as valid JSON \uXXXX escapes are 6 bytes per character.
    const escaped = literal.replace(/[\u0080-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
    expect(JSON.parse(escaped)).toEqual(JSON.parse(literal));
    expect(Buffer.byteLength(escaped)).toBeGreaterThan(COMMENTS_PROVIDER_MAX_BYTES);
    await expect(fetchCommentsPage(query, key, vi.fn(async () => new Response(escaped)))).rejects.toBeInstanceOf(CommentsResponseTooLargeError);
  });
  it('fetches a full reply page larger than the old reader limit', async () => {
    const replies = Array.from({ length: COMMENTS_PAGE_SIZE }, (_, i) => ({
      ...item('reply_' + i), snippet: { ...item().snippet, parentId: 'comment_1', textDisplay: 'お返事 2:34 '.repeat(800) },
    }));
    const body = JSON.stringify({ items: replies, nextPageToken: 'next' });
    expect(Buffer.byteLength(body)).toBeGreaterThan(256 * 1024);
    const result = await fetchCommentsPage({ ...query, parent: 'comment_1' }, key, vi.fn(async () => new Response(body)));
    expect(result.comments.map(c => c.id)).toEqual(replies.map(r => r.id));
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(COMMENTS_MAX_BYTES);
  });
  it('holds an oversized provider page as long as a completed page instead of re-spending each minute', async () => {
    let now = 0;
    const oversized = vi.fn(async (): Promise<never> => { throw new CommentsResponseTooLargeError(); });
    const cached = createCommentsCache(oversized, () => now);
    expect((await cached(query)).state).toBe('unavailable');
    now += 60_001; await cached(query);
    expect(oversized).toHaveBeenCalledTimes(1);
    now += 840_000; await cached(query);
    expect(oversized).toHaveBeenCalledTimes(2);
  });
  it('reuses completed pages, bounds entries, expires failures and suppresses in-flight duplicates', async () => {
    let now = 0;
    const provider = vi.fn(async () => ({ state: 'ok' as const, comments: [] }));
    const cached = createCommentsCache(provider, () => now);
    const first = cached(query);
    expect((await cached(query)).state).toBe('limited');
    await first;
    await cached(query);
    expect(provider).toHaveBeenCalledTimes(1);
    for (let page = 2; page <= 33; page++) await cached({ ...query, page });
    await cached(query); // oldest evicted
    expect(provider).toHaveBeenCalledTimes(34);
    now += 900001;
    await cached(query);
    expect(provider).toHaveBeenCalledTimes(35);
    const failed = vi.fn(async (): Promise<never> => { throw new Error('offline'); });
    const failures = createCommentsCache(failed, () => now);
    expect((await failures(query)).state).toBe('unavailable');
    await failures(query); expect(failed).toHaveBeenCalledTimes(1);
    now += 60001; await failures(query); expect(failed).toHaveBeenCalledTimes(2);
  });
});
