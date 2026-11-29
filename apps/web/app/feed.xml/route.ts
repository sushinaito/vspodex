import { NextResponse } from 'next/server';
import { listSyndicationStreams } from '@/lib/streams/queries';
import { SITE_NAME, getSiteDescription, getSiteUrl, siteUrl } from '@/lib/site-meta';
import { FEED_ID_ORIGIN } from '@/lib/brand';
import { getRequestLocale } from '@/lib/i18n-server';
import { translate, type Locale } from '@/lib/i18n';

// 5 min revalidate matches `listSyndicationStreams`'s cache window. RSS
// readers poll on their own schedule (Feedly ~15 min, NetNewsWire ~1 h);
// staling for 5 min between DB hits is well inside that envelope.
export const revalidate = 300;
export const runtime = 'nodejs';
// Skip static prerender. When this route was prerendered at build, the
// build-phase guard inside listSyndicationStreams returned []; that empty
// result poisoned the unstable_cache entry for the rest of the deploy.
// Going dynamic means the function only runs at request time with real
// data — and concurrent loads still collapse onto one DB hit via the
// internal unstable_cache + the s-maxage response header.
export const dynamic = 'force-dynamic';

// Cap items per IETF RSS 2.0 recommendation. 50 covers ~24 h of platform
// activity even on a busy collab day; older items get picked up via
// /sitemap.xml.
const MAX_ITEMS = 50;

// RSS 2.0 `<language>` uses ISO 639 + ISO 3166 codes (e.g. `ja`, `zh-tw`,
// `en-us`) rather than BCP-47 script subtags, so we map our internal locale
// IDs onto the closest RSS-spec value. Keeping the description and language
// tag in lock-step matters for strict feed validators and for readers that
// surface a language-mismatch warning to subscribers.
const RSS_LANGUAGE_BY_LOCALE: Record<Locale, string> = {
  ja: 'ja',
  'zh-Hant': 'zh-tw',
  'zh-Hans': 'zh-cn',
  en: 'en-us',
};

/**
 * Site-wide RSS 2.0 feed of recent live + scheduled streams. Discovered via
 * `<link rel="alternate" type="application/rss+xml" />` in the root layout.
 *
 * Item shape mirrors what a feed reader can render usefully: title carries
 * the channel name so subscribers can scan by member without expanding the
 * description, link/guid resolve to our `/watch` page (not the platform
 * URL) so clicks land on Tsubaki where the comment thread + sidebar live.
 */
export async function GET(): Promise<NextResponse> {
  // Public RSS feed: never look up a viewer session; rely only on ts-locale
  // cookie (including the negotiated cookie injected by response-cache.mjs)
  // or Accept-Language headers.
  const locale = await getRequestLocale(null);
  const streams = await listSyndicationStreams(MAX_ITEMS);
  const now = new Date();
  const channelUrl = getSiteUrl();
  const feedUrl = siteUrl('/feed.xml');
  const channelDescription = getSiteDescription(locale);
  const language = RSS_LANGUAGE_BY_LOCALE[locale];

  const items = streams
    .map((s) => {
      const watchUrl = siteUrl(`/watch/${s.platform}/${s.platformVideoId}`);
      const guid = new URL(`/watch/${s.platform}/${s.platformVideoId}`, FEED_ID_ORIGIN).toString();
      const pubDate = s.actualStartAt ?? s.scheduledStartAt ?? now;
      const itemDescription = translate(
        locale,
        s.status === 'live' ? 'feed.itemDescriptionLive' : 'feed.itemDescriptionScheduled',
        { name: s.channel.displayName, platform: s.platform },
      );
      const title = `${s.title} — ${s.channel.displayName}`;
      return [
        '    <item>',
        `      <title>${escapeXml(title)}</title>`,
        `      <link>${escapeXml(watchUrl)}</link>`,
        `      <guid isPermaLink="true">${escapeXml(guid)}</guid>`,
        `      <pubDate>${rfc822(pubDate)}</pubDate>`,
        `      <description>${escapeXml(itemDescription)}</description>`,
        '    </item>',
      ].join('\n');
    })
    .join('\n');

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>${escapeXml(`${SITE_NAME} — VTuber stream feed`)}</title>
    <link>${escapeXml(channelUrl)}</link>
    <atom:link href="${escapeXml(feedUrl)}" rel="self" type="application/rss+xml" />
    <description>${escapeXml(channelDescription)}</description>
    <language>${escapeXml(language)}</language>
    <lastBuildDate>${rfc822(now)}</lastBuildDate>
${items}
  </channel>
</rss>
`;

  return new NextResponse(xml, {
    status: 200,
    headers: {
      'Content-Type': 'application/rss+xml; charset=utf-8',
      // Public CDN cache mirrors the `revalidate` window. `stale-while-
      // revalidate` lets edge nodes serve a slightly stale feed while a
      // background refetch hits origin, so reader polls stay fast even
      // right after the 5 min window flips.
      'Cache-Control': 'public, max-age=300, s-maxage=300, stale-while-revalidate=600',
    },
  });
}

/**
 * XML 1.0 attribute/text escaping for the five predefined entities. Stream
 * titles routinely contain ampersands and quotation marks; without this a
 * single `<` in a title invalidates the whole feed for strict parsers.
 */
function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const RFC822_WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const RFC822_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

/**
 * RFC 822 datetime (RSS 2.0 `<pubDate>`). `Date.prototype.toUTCString()`
 * emits "GMT" instead of "+0000"; both are accepted by RSS parsers, but
 * +0000 is what the RSS spec example uses, so we hand-format to keep
 * strict validators (e.g. https://validator.w3.org/feed/) happy.
 *
 * Accepts `Date | string` because `unstable_cache` JSON-serializes Date
 * fields when returning a stale entry; stream rows pulled from a cache hit
 * (especially while a revalidation DB call is timing out) arrive with
 * timestamp columns as ISO strings rather than Date instances.
 */
function rfc822(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  const day = RFC822_WEEKDAYS[date.getUTCDay()];
  const dd = date.getUTCDate().toString().padStart(2, '0');
  const mon = RFC822_MONTHS[date.getUTCMonth()];
  const yyyy = date.getUTCFullYear();
  const hh = date.getUTCHours().toString().padStart(2, '0');
  const mm = date.getUTCMinutes().toString().padStart(2, '0');
  const ss = date.getUTCSeconds().toString().padStart(2, '0');
  return `${day}, ${dd} ${mon} ${yyyy} ${hh}:${mm}:${ss} +0000`;
}
