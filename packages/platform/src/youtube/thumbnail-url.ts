/**
 * YouTube's Atom RSS feed (`media:thumbnail`) writes numbered CDN hosts
 * (`i1.ytimg.com` … `i4.ytimg.com`). The web CSP `img-src` and next/image
 * remotePatterns allow only `i.ytimg.com`. Same JPEG, different hostname —
 * a clip card that keeps the RSS host is blank because the browser refuses
 * the request. Data API enrichment later stores the canonical host, which
 * is why older, enriched clips render and fresh RSS-only shorts do not.
 *
 * Do not widen `img-src` to numbered hosts: the pin exists to close img
 * exfil, and the numbered aliases are not needed once this rewrite runs.
 */
export function canonicalizeYoutubeThumbUrl(url: string): string {
  return url.replace(/^https:\/\/i\d+\.ytimg\.com\//i, 'https://i.ytimg.com/');
}
