'use client';

import { useMemo } from 'react';
import { useI18n } from '@/components/i18n-provider';
import { useHydrated } from '@/components/use-hydrated';
import { useUiPrefs } from '@/lib/preferences/use-ui-prefs';

interface Props {
  date: Date | string;
  mode?: 'time' | 'datetime' | 'relative' | 'auto';
}

type Mode = NonNullable<Props['mode']>;

/**
 * Timezone of the server-rendered text. The roster is VSpo, so JST is the
 * zone the schedule is announced in — a viewer who never hydrates (crawler,
 * reader mode, JS failure) still gets a meaningful time rather than nothing.
 */
export const SSR_TIME_ZONE = 'Asia/Tokyo';

/**
 * Render a Date in the viewer's local timezone, or in Japan time when the
 * viewer chose that on the settings page (`timeZone: 'jst'`).
 *
 * The server (and the hydration render) emit a deterministic Asia/Tokyo
 * rendering; the first post-hydration render swaps in the viewer's own zone
 * and locale. Before this the SSR output was an EMPTY <time>, so every
 * timestamp on the site was blank until hydration — a visible flash, and
 * nothing at all for anyone without JS. `suppressHydrationWarning` covers the
 * one element whose text differs between the two renders (ICU builds can
 * disagree on a narrow space; the re-render corrects the DOM regardless).
 *
 * Modes:
 *   - `time`     — H:MM
 *   - `datetime` — Mon D, H:MM (year added when not the current year)
 *   - `relative` — "3 hours ago"
 *   - `auto`     — relative within 24h, datetime beyond. Useful for ended-
 *                  stream timestamps where we want freshness for today's
 *                  streams but a precise date for older entries.
 */
export function LocalTime({ date, mode = 'datetime' }: Props) {
  const { locale } = useI18n();
  const hydrated = useHydrated();
  const { timeZone } = useUiPrefs();
  const d = useMemo(() => (typeof date === 'string' ? new Date(date) : date), [date]);
  const text = formatLocalTime(d, mode, locale, hydrated && timeZone === 'local' ? undefined : SSR_TIME_ZONE);

  return (
    <time className="ts-local-time" dateTime={d.toISOString()} suppressHydrationWarning>
      {text}
    </time>
  );
}

/**
 * The text LocalTime shows. `timeZone` undefined = the runtime's local zone
 * (the viewer's browser); the server passes SSR_TIME_ZONE.
 */
export function formatLocalTime(d: Date, mode: Mode, locale: string, timeZone?: string): string {
  if (mode === 'time') {
    return new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', timeZone }).format(d);
  }
  if (mode === 'datetime') {
    return formatDateTime(d, locale, timeZone);
  }
  if (mode === 'auto') {
    const abs = Math.abs(d.getTime() - Date.now());
    return abs < 86_400_000 ? formatRelative(d, locale) : formatDateTime(d, locale, timeZone);
  }
  return formatRelative(d, locale);
}

function formatDateTime(d: Date, locale: string, timeZone?: string): string {
  const yearOf = (x: Date) => new Intl.DateTimeFormat('en-US', { year: 'numeric', timeZone }).format(x);
  const includeYear = yearOf(d) !== yearOf(new Date());
  return new Intl.DateTimeFormat(locale, {
    ...(includeYear ? { year: 'numeric' } : {}),
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone,
  }).format(d);
}

function formatRelative(d: Date, locale: string): string {
  const diffMs = d.getTime() - Date.now();
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  const abs = Math.abs(diffMs);
  if (abs < 60_000) return rtf.format(Math.round(diffMs / 1000), 'second');
  if (abs < 3_600_000) return rtf.format(Math.round(diffMs / 60_000), 'minute');
  if (abs < 86_400_000) return rtf.format(Math.round(diffMs / 3_600_000), 'hour');
  return rtf.format(Math.round(diffMs / 86_400_000), 'day');
}
