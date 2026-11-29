/**
 * Surfaces a poller-staleness warning at the top of the home page when
 * one or more channel links fall behind their configured poll cadence plus
 * the freshness grace. Without this, a Worker outage produces "ghost live"
 * cards with no visual hint that the underlying data is stale. The banner is
 * server-rendered, so it appears the moment the page loads — no client wait.
 */
interface Props {
  /** Age of the oldest materially overdue poll. */
  ageMs: number;
  locale: Locale;
}

export function StaleBanner({ ageMs, locale }: Props) {
  const age = formatAge(ageMs, locale);
  return (
    <div className="ts-stale-banner" role="status">
      <span className="ts-stale-banner__icon" aria-hidden>⚠</span>
      <span className="ts-stale-banner__text">
        {translate(locale, 'stale.message', { age })}
      </span>
    </div>
  );
}

function formatAge(ms: number, locale: Locale): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return translate(locale, 'stale.ageMinutes', { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return translate(locale, 'stale.ageHours', { count: hours });
  const days = Math.floor(hours / 24);
  return translate(locale, 'stale.ageDays', { count: days });
}
import type { Locale } from '@/lib/i18n';
import { translate } from '@/lib/i18n';
