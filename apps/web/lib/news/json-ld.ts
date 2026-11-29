import { translate, type Locale } from '@/lib/i18n';
import { getRouteAlternates, siteUrl } from '@/lib/site-meta';
import type { NewsKind } from './kinds';
import { pageOut, streamOut } from './link-outs';
import { newsText, type NewsItem } from './model';

const MAX_EVENTS_JSONLD = 20;

/**
 * Kinds that are dated happenings (docs/automations/vspo-news/GROK-ROUTINE.md):
 * `stream` is a big stream project, a radio show or a guest appearance, and
 * `event` is something people attend in person. The rest are not events:
 * `merch` and `campaign` are goods or promotions on sale, `collab` is a brand
 * tie-up with no place to go, `game` a release, `announcement` and
 * `milestone` news. Google's event guidelines forbid marking up sales and
 * promotions as events.
 */
const EVENT_KINDS: ReadonlySet<NewsKind> = new Set(['stream', 'event']);

const YOUTUBE_REF = /^youtube:([A-Za-z0-9_-]{11})$/;
const TWITCH_VIDEO_REF = /^twitch:(\d{5,15})$/;

/**
 * ISO 8601 as Schema.org Date/DateTime expects it: a date, or a date-time with
 * an explicit zone (a zoneless time is ambiguous for an online event).
 */
const ISO_DATE_OR_DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-](\d{2}):(\d{2})))?$/;

/**
 * The trimmed value when it is a real ISO 8601 calendar date or date-time,
 * else null. `Date.parse()` alone is not enough: it rolls 2026-02-30 over to
 * March 2 and accepts non-ISO strings such as 12/01/2026.
 */
function isoDate(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  const m = ISO_DATE_OR_DATE_TIME.exec(text);
  if (!m) return null;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (month < 1 || month > 12 || day < 1) return null;
  if (day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return null;
  if (m[4] !== undefined) {
    if (Number(m[4]) > 23 || Number(m[5]) > 59 || (m[6] !== undefined && Number(m[6]) > 59)) return null;
    if (m[7] !== undefined && (Number(m[7]) > 23 || Number(m[8]) > 59)) return null;
  }
  return Number.isNaN(Date.parse(text)) ? null : text;
}

function safeHttpsUrl(value: string | null | undefined): string | undefined {
  if (!value || !/^https:\/\/\S+$/i.test(value.trim())) return undefined;
  return value.trim();
}

/**
 * Where the item's stream is watched, from its stream reference
 * (lib/news/publish.ts): a YouTube or Twitch video VspoDex plays, or a stream
 * it links out to. Null when the item names no stream.
 */
function streamUrl(ref: string | null | undefined): string | null {
  if (!ref) return null;
  const youtube = YOUTUBE_REF.exec(ref);
  if (youtube) return `https://www.youtube.com/watch?v=${youtube[1]}`;
  const twitch = TWITCH_VIDEO_REF.exec(ref);
  if (twitch) return `https://www.twitch.tv/videos/${twitch[1]}`;
  return streamOut(ref)?.href ?? null;
}

/**
 * Pure Schema.org ItemList + Event JSON-LD builder for `/events`.
 * Uses only already-loaded `NewsItem[]` so it adds zero database queries and
 * preserves the page's TEMP-UNCACHE session-free invariant.
 *
 * An item becomes an online `Event` only when it is a dated happening and
 * names the stream people watch. We store no venue address and Google
 * requires a location, so an in-person event without a stream is left out
 * rather than given a made-up place.
 */
export function buildEventsJsonLd(
  items: readonly NewsItem[],
  locale: Locale,
  pageUrl: string,
): Record<string, unknown> | null {
  const dated = items
    .map((item) => {
      if (!EVENT_KINDS.has(item.kind)) return null;
      const startDate = isoDate(item.startsAt);
      if (!startDate) return null;
      const watchUrl = streamUrl(item.streamRef);
      if (!watchUrl) return null;
      const name = newsText(item.title, locale).trim();
      if (!name) return null;
      const end = isoDate(item.endsAt);
      const endDate = end && Date.parse(end) >= Date.parse(startDate) ? end : undefined;
      const description = newsText(item.summary, locale).trim() || undefined;
      const image = safeHttpsUrl(item.imageUrl);
      const performer =
        item.members.length > 0
          ? item.members.map((m) => ({
              '@type': 'Person',
              name: m.name,
              url: siteUrl(getRouteAlternates(`/channel/${encodeURIComponent(m.slug)}`, locale).canonical),
            }))
          : undefined;

      return {
        '@type': 'Event',
        name,
        ...(description ? { description } : {}),
        startDate,
        ...(endDate ? { endDate } : {}),
        eventStatus: 'https://schema.org/EventScheduled',
        eventAttendanceMode: 'https://schema.org/OnlineEventAttendanceMode',
        // The official event, store or ticket page when the post links one,
        // otherwise the stream itself. /events renders no per-item anchors.
        url: (item.linkUrl ? pageOut(item.linkUrl)?.href : undefined) ?? watchUrl,
        location: {
          '@type': 'VirtualLocation',
          url: watchUrl,
        },
        ...(image ? { image } : {}),
        ...(performer ? { performer } : {}),
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    .slice(0, MAX_EVENTS_JSONLD);

  if (dated.length === 0) return null;

  return {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: translate(locale, 'news.title'),
    description: translate(locale, 'news.description'),
    url: pageUrl,
    inLanguage: locale,
    numberOfItems: dated.length,
    itemListElement: dated.map((item, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      item,
    })),
  };
}
