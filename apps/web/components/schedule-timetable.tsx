import Link from 'next/link';
import type { ConsoleStreamRow } from '@/components/console/types';
import { avatarAt } from '@/lib/img';
import { translate, type Locale } from '@/lib/i18n';
import {
  TIMETABLE_TIME_ZONE,
  buildScheduleTimetable,
  formatJstTime,
} from '@/lib/streams/schedule-timetable';

/**
 * Today's and tomorrow's schedule as a compact, text-first timetable — the
 * view a schedule search (ぶいすぽ 配信予定) expects, above the card grid of
 * the upcoming tab.
 *
 * A server component on purpose: times are printed in Japan time on the
 * server, so the HTML a crawler indexes and a phone paints first already
 * reads as a schedule, and there is no client clock to disagree with it on
 * hydration. It only re-presents rows the page already loaded; it never
 * queries anything itself.
 */
export function ScheduleTimetable({
  rows,
  nowMs,
  locale,
}: {
  rows: readonly ConsoleStreamRow[];
  nowMs: number;
  locale: Locale;
}) {
  const t = (key: Parameters<typeof translate>[1]) => translate(locale, key);
  const days = buildScheduleTimetable(rows, nowMs);
  const dayLabel = new Intl.DateTimeFormat(locale, {
    timeZone: TIMETABLE_TIME_ZONE,
    month: 'long',
    day: 'numeric',
    weekday: 'short',
  });
  const relative = [t('streams.timetableToday'), t('streams.timetableTomorrow')];

  return (
    <section className="ts-timetable" data-timetable="" aria-labelledby="ts-timetable-title">
      <div className="ts-timetable__head">
        <h2 id="ts-timetable-title" className="ts-timetable__title">
          {t('streams.timetableTitle')}
        </h2>
        <span className="ts-timetable__zone">{t('streams.timetableZone')}</span>
      </div>
      <div className="ts-timetable__days">
        {days.map((day) => (
          <div key={day.dateKey} className="ts-timetable__day" data-date={day.dateKey} data-offset={day.offset}>
            <h3 className="ts-timetable__dayhead">
              <time dateTime={day.dateKey}>{dayLabel.format(Date.parse(`${day.dateKey}T12:00:00+09:00`))}</time>
              {relative[day.offset] && <span className="ts-timetable__rel">{relative[day.offset]}</span>}
            </h3>
            {day.rows.length === 0 ? (
              <p className="ts-timetable__empty">{t('streams.timetableEmpty')}</p>
            ) : (
              <ol className="ts-timetable__list">
                {day.rows.map((s) => {
                  const avatar = avatarAt(s.channel.avatarUrl, 48);
                  return (
                    <li key={s.id} className="ts-timetable__row" data-id={s.id}>
                      <time className="ts-timetable__time" dateTime={s.scheduledStartAt!}>
                        {formatJstTime(s.scheduledStartAt!)}
                      </time>
                      <Link href={`/channel/${s.channel.slug}`} prefetch={false} className="ts-timetable__channel">
                        {avatar ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            src={avatar}
                            alt=""
                            width={20}
                            height={20}
                            loading="lazy"
                            decoding="async"
                            referrerPolicy="no-referrer"
                          />
                        ) : (
                          <span className="ts-timetable__avatar-fallback" aria-hidden>
                            {s.channel.displayName.slice(0, 1)}
                          </span>
                        )}
                        <span className="ts-timetable__name">{s.channel.displayName}</span>
                      </Link>
                      <Link
                        href={`/watch/${s.platform}/${s.platformVideoId}`}
                        prefetch={false}
                        className="ts-timetable__title-link"
                        title={s.title}
                      >
                        {s.isMembersOnly === true && (
                          <span className="ts-timetable__tag">{t('stream.membersOnlyBadge')}</span>
                        )}
                        {s.title}
                      </Link>
                    </li>
                  );
                })}
              </ol>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}
