import Link from 'next/link';
import type { Locale } from '@/lib/i18n';
import { LiveDot } from '@/components/console/icon';
import {
  STREAMS_STATUSES,
  buildArchiveHref,
  forStreamsStatus,
  streamsBasePath,
  type ArchiveFilterState,
  type StreamsStatus,
} from '@/lib/streams/archive-filters';

interface Props {
  active: StreamsStatus;
  /** The current selection — each tab re-expresses it for its own status. */
  filters: ArchiveFilterState;
  /** Size of each status under the facets the three tabs share. */
  counts: Record<StreamsStatus, number>;
  labels: Record<StreamsStatus, string>;
  ariaLabel: string;
  /** Locale for digit grouping in the count badges. */
  locale: Locale;
}

/**
 * The status segmented control of `/streams` — Live / Upcoming / Past.
 *
 * Three real links, not a client toggle: each status is its own URL with
 * its own CDN entry and its own facet spec, so a tab is a navigation. The
 * href carries the current selection through `forStreamsStatus`, which
 * keeps the facets the target offers (game, platform, branch, member) and
 * resets the ones it does not — flipping Past → Live must not silently
 * carry a `?range=` the live tab would then ignore.
 *
 * Every link is `prefetch={false}`: each tab is a full serverless render.
 * The counts describe the shared narrowing only, so the badge on a tab is
 * what the viewer will find after clicking it. Live also carries the
 * pulsing dot when anything is on, so a glance at the tabs answers "is
 * anyone live?" before the grid renders.
 */
export function StreamsTabs({ active, filters, counts, labels, ariaLabel, locale }: Props) {
  const nf = new Intl.NumberFormat(locale);
  return (
    <nav className="ts-streams-tabs" aria-label={ariaLabel}>
      {STREAMS_STATUSES.map((status) => {
        const isOn = status === active;
        const showDot = status === 'live' && counts.live > 0;
        return (
          <Link
            key={status}
            href={buildArchiveHref(streamsBasePath(status, locale), forStreamsStatus(filters, status))}
            prefetch={false}
            className={`ts-streams-tab${isOn ? ' is-on' : ''}`}
            aria-current={isOn ? 'page' : undefined}
          >
            {showDot && <LiveDot size={7} />}
            <span className="ts-streams-tab__label">{labels[status]}</span>
            <span className="ts-streams-tab__count">{nf.format(counts[status])}</span>
          </Link>
        );
      })}
    </nav>
  );
}
