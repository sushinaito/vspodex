import { getOngoingEventMultiViews } from '@/lib/events/ongoing';
import { OngoingEventBanner } from '@/components/ongoing-event-banner';
import type { Locale } from '@/lib/i18n';
import { withOptionalDataDeadline } from '@/lib/optional-data-deadline';

/** Keep the shared home payload bounded without hiding events from the
 *  watch page's share-link validator. */
const MAX_BANNER_EVENTS = 3;

/**
 * Server half of the home-page "watch together" banner. Fetches ongoing
 * events (team sub-events folded, ≥2 members live) through the
 * `streams`-tagged cachedQuery
 * — so it stays fresh by invalidation like the rest of the home feed — and
 * hands the full candidate sets to the client banner, which can then open
 * the multi-view picker without any further requests.
 *
 * Nothing here is per-viewer, so it's safe for the CDN-cached home bake.
 * Renders nothing (not an empty shell) when no event qualifies.
 */
/**
 * Display gate for the banner (NOT the shared query — that doubles as the
 * watch page's `?mv=` share-link validator, and gating there would break
 * existing deep links the moment an event dips below the bar):
 *
 *  - `roster.length >= 4`: only sizable VSPO turnouts earn home-page real
 *    estate. Externals don't count toward the bar — they enrich the picker,
 *    they don't justify the tile.
 *  - `description` present: the tile is curation-gated (opt-IN). A
 *    worker-minted event never reaches the banner until the stream-health
 *    routine has researched and written its one-liner, so the home page
 *    never shows a bare "Collab event (date)" heading.
 *  - `!bannerHidden` stays as the routine's demote lever for a curated
 *    event that turns out to be junk.
 */
const MIN_BANNER_ROSTER = 4;

export async function OngoingEventRail({ locale }: { locale: Locale }) {
  const events = await withOptionalDataDeadline(
    'ongoing-event-rail',
    [],
    getOngoingEventMultiViews,
  );
  if (events.length === 0) return null;
  const shown = events
    .filter(
      (ev) =>
        ev.roster.length >= MIN_BANNER_ROSTER &&
        ev.description !== null &&
        !ev.bannerHidden,
    )
    .slice(0, MAX_BANNER_EVENTS);
  if (shown.length === 0) return null;
  return <OngoingEventBanner events={shown} locale={locale} />;
}
