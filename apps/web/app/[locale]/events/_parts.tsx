import type { Locale, TranslationKey } from '@/lib/i18n';
import type { NewsItem, NewsKind, NewsMember } from '@/lib/news/model';

export type T = (key: TranslationKey, values?: Record<string, string | number>) => string;

export const kindLabel = (kind: NewsKind, t: T) => t(`news.kind.${kind}` as TranslationKey);

export function Faces({ members, size = 28, ring = true }: { members: NewsMember[]; size?: number; ring?: boolean }) {
  if (members.length === 0) return null;
  return (
    <span className="ts-nx-faces" style={{ ['--s' as string]: `${size}px` }}>
      {members.map((member) => (
        <span
          key={member.slug}
          className={ring ? 'ts-nx-face ts-nx-face--ring' : 'ts-nx-face'}
          title={member.name}
        >
          {member.avatar ? (
            // Third-party avatar, hotlinked like the rest of the site.
            // eslint-disable-next-line @next/next/no-img-element
            <img src={member.avatar} alt="" loading="lazy" referrerPolicy="no-referrer" />
          ) : (
            member.name.slice(0, 1)
          )}
        </span>
      ))}
    </span>
  );
}

export const memberNames = (members: NewsMember[]) => members.map((m) => m.name).join('・');

export function formatDay(iso: string, locale: Locale, opts: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', weekday: 'short' }) {
  return new Intl.DateTimeFormat(locale, { ...opts, timeZone: 'Asia/Tokyo' }).format(new Date(iso));
}

export function formatTime(iso: string, locale: Locale) {
  return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Tokyo' }).format(new Date(iso));
}

export const hasClock = (iso: string, locale: Locale) => formatTime(iso, locale) !== '00:00';

export function ago(iso: string, now: Date, t: T) {
  const minutes = Math.max(1, Math.round((now.getTime() - Date.parse(iso)) / 60_000));
  if (minutes < 60) return t('news.minutesAgo', { count: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 24) return t('news.hoursAgo', { count: hours });
  return t('news.daysAgo', { count: Math.round(hours / 24) });
}

/** The next moment that matters for an item: its close if open, else its start. */
export function nextMoment(item: NewsItem, now: Date): { at: string; type: 'start' | 'end' } | null {
  const t = now.getTime();
  if (item.startsAt && Date.parse(item.startsAt) > t) return { at: item.startsAt, type: 'start' };
  if (item.endsAt && Date.parse(item.endsAt) > t) return { at: item.endsAt, type: 'end' };
  return null;
}

export function SourceLink({ item, className }: { item: NewsItem; className?: string }) {
  const source = item.sources[0];
  if (!source) return null;
  return (
    <a className={className ?? 'ts-nx-src'} href={source.url} target="_blank" rel="noopener noreferrer nofollow">
      <svg width="11" height="11" viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">
        <path d="M17.8 3h3.1l-6.8 7.7L22 21h-6.2l-4.9-6.3L5.3 21H2.2l7.2-8.3L1.8 3h6.4l4.4 5.8L17.8 3zm-1.1 16.2h1.7L7.4 4.7H5.6l11.1 14.5z" />
      </svg>
      @{source.handle}
      {item.sources.length > 1 ? <span className="ts-nx-src__more">+{item.sources.length - 1}</span> : null}
    </a>
  );
}
