import type { NewsKind, NewsText } from './kinds';

/** Rows as the news database stores them; the page maps members to the roster. */
export interface StoredSource {
  statusId: string;
  handle: string;
  postedAt: string;
  official: boolean;
}

export interface StoredNews {
  id: string;
  kind: NewsKind;
  importance: 1 | 2 | 3;
  title: NewsText;
  summary: NewsText;
  members: string[];
  startsAt: string | null;
  endsAt: string | null;
  /** The linked official page's preview image when there is one, else the post's own media. */
  imageUrl: string | null;
  streamRef: string | null;
  /** The official store, event or ticket page the post links to. */
  linkUrl: string | null;
  lastPostedAt: string;
  /** Any of the item's stored posts is official, including ones `sources` leaves out. */
  official: boolean;
  sources: StoredSource[];
}

/** The binding subset this module uses (Workers D1 or Miniflare). */
export interface NewsDb {
  prepare(sql: string): { bind(...values: unknown[]): unknown };
  batch(statements: unknown[]): Promise<{ success?: boolean; results?: unknown[]; meta?: { rows_written?: number } }[]>;
}

/** Newest posts in the last 30 days. */
export const FEED_LIMIT = 60;
/** Upcoming starts, and open or upcoming windows, each soonest first: the schedule's own selection. */
export const UPCOMING_LIMIT = 40;
/** Per item: the first post (it names the item and is the tile's link) and the three newest. */
const SOURCES_PER_ITEM = 4;
/** The most items one feed read returns; stream-reference lookups are sized to it. */
export const ITEM_LIMIT = FEED_LIMIT + 2 * UPCOMING_LIMIT;
const SOURCE_LIMIT = ITEM_LIMIT * SOURCES_PER_ITEM;
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

/**
 * Three bounded index ranges, so expired history is never scanned: an older
 * deadline is not crowded out by sixty newer posts, and the schedule does not
 * depend on how busy the month was.
 */
const PICK = `pick(id) AS (
  SELECT id FROM (SELECT id FROM news_item INDEXED BY news_item_feed
    WHERE status = 'published' AND last_posted_at >= ?1 ORDER BY last_posted_at DESC LIMIT ${FEED_LIMIT})
  UNION SELECT id FROM (SELECT id FROM news_item INDEXED BY news_item_starts
    WHERE status = 'published' AND starts_at >= ?2 ORDER BY starts_at LIMIT ${UPCOMING_LIMIT})
  UNION SELECT id FROM (SELECT id FROM news_item INDEXED BY news_item_ends
    WHERE status = 'published' AND ends_at >= ?2 ORDER BY ends_at LIMIT ${UPCOMING_LIMIT}))`;

/**
 * The page's one read: published items posted in the last 30 days, plus the
 * soonest upcoming or still-open ones, and each item's first and newest
 * sources. One read-only batch, at most 140 items and 560 sources.
 */
export async function readNewsFeed(db: NewsDb, now: Date): Promise<StoredNews[]> {
  const since = iso(now.getTime() - 30 * DAY);
  const at = iso(now.getTime());
  const receipts = await db.batch([
    db.prepare(
      `WITH ${PICK}
       SELECT i.id, i.kind, i.importance, i.title, i.summary, i.members, i.starts_at AS startsAt, i.ends_at AS endsAt,
         coalesce(i.link_image_url, i.image_url) AS imageUrl, i.stream_ref AS streamRef, i.link_url AS linkUrl, i.last_posted_at AS lastPostedAt,
         EXISTS (SELECT 1 FROM news_source o WHERE o.item_id = i.id AND o.official = 1) AS official
       FROM pick CROSS JOIN news_item i ON i.id = pick.id ORDER BY i.last_posted_at DESC, i.id`,
    ).bind(since, at),
    db.prepare(
      `WITH ${PICK}, ranked AS (
         SELECT s.item_id, s.status_id, s.handle, s.posted_at, s.official,
           row_number() OVER (PARTITION BY s.item_id ORDER BY s.posted_at, s.status_id) AS first_n,
           row_number() OVER (PARTITION BY s.item_id ORDER BY s.posted_at DESC, s.status_id DESC) AS last_n
         FROM pick CROSS JOIN news_source s ON s.item_id = pick.id)
       SELECT item_id AS itemId, status_id AS statusId, handle, posted_at AS postedAt, official
       FROM ranked WHERE first_n = 1 OR last_n < ${SOURCES_PER_ITEM} ORDER BY item_id, posted_at, status_id`,
    ).bind(since, at),
  ]);
  if (
    !Array.isArray(receipts) || receipts.length !== 2
    || receipts.some((r) => r?.success !== true || !Array.isArray(r.results) || r.meta?.rows_written !== 0)
  ) throw new Error('Invalid news feed receipt');
  const [itemRows, sourceRows] = receipts.map((r) => r.results as Record<string, unknown>[]) as [Record<string, unknown>[], Record<string, unknown>[]];
  if (itemRows.length > ITEM_LIMIT || sourceRows.length > SOURCE_LIMIT) throw new Error('Over-bound news feed receipt');
  const sources = new Map<string, StoredSource[]>();
  for (const row of sourceRows) {
    const list = sources.get(String(row.itemId)) ?? [];
    list.push({ statusId: String(row.statusId), handle: String(row.handle), postedAt: String(row.postedAt), official: row.official === 1 });
    sources.set(String(row.itemId), list);
  }
  return itemRows.map((row) => ({
    id: String(row.id),
    kind: row.kind as NewsKind,
    importance: Number(row.importance) as 1 | 2 | 3,
    title: JSON.parse(String(row.title)) as NewsText,
    summary: JSON.parse(String(row.summary)) as NewsText,
    members: JSON.parse(String(row.members)) as string[],
    startsAt: (row.startsAt as string | null) ?? null,
    endsAt: (row.endsAt as string | null) ?? null,
    imageUrl: (row.imageUrl as string | null) ?? null,
    streamRef: (row.streamRef as string | null) ?? null,
    linkUrl: (row.linkUrl as string | null) ?? null,
    lastPostedAt: String(row.lastPostedAt),
    official: row.official === 1,
    sources: sources.get(String(row.id)) ?? [],
  }));
}
