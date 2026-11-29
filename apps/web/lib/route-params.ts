/**
 * Normalize a dynamic route segment before using it as a lookup key.
 *
 * Next 16 is inconsistent about decoding `params`: `generateMetadata` and the
 * `opengraph-image` route receive the segment already percent-decoded, while
 * the page component receives it raw. For ids built only from URL-safe
 * characters the two are byte-identical, which is why the discrepancy stayed
 * invisible for so long — every YouTube video id (`[A-Za-z0-9_-]{11}`) and
 * every numeric Twitch VOD id survives encoding untouched.
 *
 * Legacy Twitch schedule placeholders are the exception. Older adapter builds
 * synthesized `schedule:<base64>` ids, which carry `:` and a trailing `=`.
 * Those encode to `%3A` / `%3D`, so the page component looked up a key that
 * did not exist in `stream.platform_video_id` and fell through to `notFound()`
 * while metadata resolved correctly. Current builds no longer ingest these
 * placeholders, but decoding remains necessary for old saved URLs and rows.
 *
 * Decoding here is safe to apply on either form:
 *   - A value with no `%` cannot have been encoded, so it is returned as-is.
 *   - Platform video ids never contain a literal `%`, so an already-decoded
 *     value round-trips unchanged.
 *   - A malformed escape sequence (`%zz`) makes `decodeURIComponent` throw;
 *     we keep the raw value so a hand-typed URL 404s normally instead of
 *     500ing the route.
 *
 * Call it at every point that turns a route param into a query key, so all
 * three of Next's entry points agree no matter which of them it decodes.
 */
export function decodeRouteParam(value: string): string {
  if (!value.includes('%')) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
