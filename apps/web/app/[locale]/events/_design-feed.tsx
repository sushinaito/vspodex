import { Fragment } from 'react';
import type { Locale } from '@/lib/i18n';
import type { NewsKind } from '@/lib/news/kinds';
import { linkOuts, type LinkOut } from '@/lib/news/link-outs';
import { newsText, postedAt, type NewsItem, type NewsMember } from '@/lib/news/model';
import { ordinal, type RosterMember, type RosterMoment } from '@/lib/news/roster-calendar';
import { itemKey, rosterKey, type StreamLink } from '@/lib/news/stream-links';
import { siteUrl } from '@/lib/site-meta';
import { Faces, SourceLink, ago, formatDay, formatTime, hasClock, kindLabel, memberNames, type T } from './_parts';
import { Countdown } from './_countdown';
import { PagedPosts } from './_paged-posts';
import { OpenPost, PostTile } from './_post-reader';
import { googleCalendarUrl, momentEvent, rosterEvent, spanEvent } from './_calendar';
import { heroTags, matchDay, tagFor, type ScheduleDay, type ScheduleEntry } from './_matchday-data';
import { Schedule, type ScheduleDayView } from './_schedule';

const DAY_MS = 86_400_000;
const JST_MS = 9 * 3_600_000;

const rosterName = (m: RosterMember, locale: Locale) => (locale === 'en' ? m.name.en : m.name.ja);
const asFaces = (members: RosterMember[], locale: Locale) =>
  members.map((m) => ({ slug: m.slug, name: rosterName(m, locale), avatar: m.avatar, color: m.color }));

function rosterLabel(moment: RosterMoment, locale: Locale, t: T) {
  const name = moment.members.map((m) => rosterName(m, locale)).join(locale === 'en' ? ' & ' : '・');
  return moment.type === 'birthday'
    ? t('news.birthdayOf', { name })
    : t('news.anniversaryOf', { name, n: locale === 'en' ? ordinal(moment.years!) : moment.years! });
}

/** The item's open window or upcoming date, in one short line. Dates and clocks are JST, and say so. */
function whenLine(item: NewsItem, now: Date, locale: Locale) {
  const md = (iso: string) => formatDay(iso, locale, { month: 'numeric', day: 'numeric' });
  if (item.startsAt && item.endsAt) return `${md(item.startsAt)} → ${md(item.endsAt)} ${formatTime(item.endsAt, locale)} JST`;
  const at = item.startsAt ?? item.endsAt;
  if (!at) return null;
  return `${md(at)}${hasClock(at, locale) ? ` ${formatTime(at, locale)} JST` : ''}${Date.parse(at) < now.getTime() ? ' ✓' : ''}`;
}

/** Where a tile leads: its stream when one is known, else the original X post. */
function target(link: StreamLink | undefined, fallback: string | undefined) {
  if (link) return { href: link.href, stream: true, external: false };
  return { href: fallback, stream: false, external: true };
}
const linkProps = (to: { href?: string; external: boolean }) =>
  to.external ? { href: to.href, target: '_blank', rel: 'noopener noreferrer nofollow' } : { href: to.href };

/** Links an event's details carry: where the tile leads (absolute) and this page. */
const calendarLinks = (href: string | undefined, locale: Locale) =>
  [href ? (/^https?:\/\//.test(href) ? href : siteUrl(href)) : null, siteUrl(`/${locale}/events`)].filter((l): l is string => !!l);

const ICON = { width: 24, height: 24, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeLinecap: 'round', strokeLinejoin: 'round' } as const;

function CalendarIcon({ size = 14 }: { size?: number }) {
  return (
    <svg {...ICON} width={size} height={size} strokeWidth="2" aria-hidden="true">
      <rect x="3.5" y="5" width="17" height="15.5" rx="2.5" />
      <path d="M3.5 10h17M8 3v4M16 3v4M12 13.5v4M10 15.5h4" />
    </svg>
  );
}

function PlayIcon({ size = 10 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M7 4.5v15l12.5-7.5z" />
    </svg>
  );
}

function XIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">
      <path d="M17.8 3h3.1l-6.8 7.7L22 21h-6.2l-4.9-6.3L5.3 21H2.2l7.2-8.3L1.8 3h6.4l4.4 5.8L17.8 3zm-1.1 16.2h1.7L7.4 4.7H5.6l11.1 14.5z" />
    </svg>
  );
}

function OutIcon() {
  return (
    <svg {...ICON} width="11" height="11" strokeWidth="2.4" aria-hidden="true">
      <path d="M8 16L16 8M9.5 8H16v6.5" />
    </svg>
  );
}

const OUT_LABEL = {
  twitcasting: 'news.out.twitcasting',
  niconico: 'news.out.niconico',
  twitch: 'news.out.twitch',
  store: 'news.out.store',
  event: 'news.out.event',
  tickets: 'news.out.tickets',
} as const;
const STREAM_SITES = new Set<LinkOut['site']>(['twitcasting', 'niconico', 'twitch']);

/**
 * Links out to where the news happens: a stream on a site VspoDex does not play, and the official
 * store, event or ticket page. Never inside the tile's own link; each name carries the item's title.
 */
function LinkOuts({ outs, title, t, className }: { outs: LinkOut[]; title: string; t: T; className: string }) {
  if (outs.length === 0) return null;
  return (
    <span className={className}>
      {outs.map((out) => {
        const label = t(OUT_LABEL[out.site]);
        return (
          <a key={out.href} href={out.href} target="_blank" rel="noopener noreferrer nofollow" aria-label={`${label}: ${title}`} data-site={out.site}>
            {STREAM_SITES.has(out.site) ? <PlayIcon size={9} /> : null}
            {label}
            <OutIcon />
          </a>
        );
      })}
    </span>
  );
}

/** One outline per kind, for a post with no picture and no member to show. */
const KIND_ICON: Record<NewsKind, string> = {
  event: 'M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8L3.5 9.7l5.9-.9z',
  collab: 'M9 7a5 5 0 1 0 0 10A5 5 0 0 0 9 7zM15 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10z',
  merch: 'M5 8h14l-1.2 12H6.2zM9 8V6.5a3 3 0 0 1 6 0V8',
  campaign: 'M4 10h16v10H4zM3 7h18v3H3zM12 7v13M12 7c-1.5-3.5-5.5-3-4.5 0M12 7c1.5-3.5 5.5-3 4.5 0',
  stream: 'M3 5h18v14H3zM10 9l5 3-5 3z',
  game: 'M7 8h10a4.5 4.5 0 0 1 0 9h-1.5L13 15h-2l-2.5 2H7a4.5 4.5 0 0 1 0-9zM8 11v3M6.5 12.5h3M15.5 11.5h.01M17.5 13.5h.01',
  announcement: 'M4 10v4h3l6 4V6l-6 4zM16.5 9a4 4 0 0 1 0 6',
  milestone: 'M8 4h8v5a4 4 0 0 1-8 0zM8 6H5a3 3 0 0 0 3 4M16 6h3a3 3 0 0 1-3 4M12 13v4M9 20h6',
};

const isAccountPicture = (url: string) => /^https:\/\/pbs\.twimg\.com\/profile_images\//.test(url);

/**
 * Every tile shows a picture (owner, 2026-10-09). The post's own image; else
 * its members' portraits over a blurred copy of the first; else the posting
 * account's picture the same way; else the kind's outline on a plain tile.
 */
function Art({ item, t, eager = false }: { item: NewsItem; t: T; eager?: boolean }) {
  const img = { alt: '', referrerPolicy: 'no-referrer' as const, ...(eager ? {} : { loading: 'lazy' as const }) };
  if (item.imageUrl && !isAccountPicture(item.imageUrl)) {
    // eslint-disable-next-line @next/next/no-img-element, jsx-a11y/alt-text
    return <img src={item.imageUrl} {...img} />;
  }
  const faces = item.members.filter((m) => m.avatar).slice(0, 3);
  if (faces.length) {
    return (
      <>
        {/* eslint-disable-next-line @next/next/no-img-element, jsx-a11y/alt-text */}
        <img className="ts-md-art__blur" src={faces[0]!.avatar!} {...img} />
        <span className="ts-md-art ts-md-art--members">
          {faces.map((m) => (
            // eslint-disable-next-line @next/next/no-img-element, jsx-a11y/alt-text
            <img key={m.slug} src={m.avatar!} {...img} />
          ))}
        </span>
      </>
    );
  }
  if (item.imageUrl) {
    return (
      <>
        {/* eslint-disable-next-line @next/next/no-img-element, jsx-a11y/alt-text */}
        <img className="ts-md-art__blur" src={item.imageUrl} {...img} />
        <span className="ts-md-art ts-md-art--logo">
          {/* eslint-disable-next-line @next/next/no-img-element, jsx-a11y/alt-text */}
          <img src={item.imageUrl} {...img} />
        </span>
      </>
    );
  }
  return (
    <span className="ts-md-art ts-md-art--kind">
      <svg {...ICON} strokeWidth="1.4" aria-hidden="true">
        <path d={KIND_ICON[item.kind]} />
      </svg>
      <small>{kindLabel(item.kind, t)}</small>
    </span>
  );
}

/**
 * Opens Google Calendar with the event filled in; the visitor saves it there. Never inside another
 * link. The accessible name carries the event, so a screen reader's links list tells them apart.
 */
function CalendarLink({ href, label, name, className, wide = false }: { href: string; label: string; name: string; className: string; wide?: boolean }) {
  return (
    <a className={className} href={href} target="_blank" rel="noopener noreferrer nofollow" aria-label={`${label}: ${name}`} title={label}>
      <CalendarIcon size={wide ? 15 : 14} />
      {wide ? <span className="ts-md-cta__label">{label}</span> : null}
    </a>
  );
}

/** Faces a schedule row shows before the rest collapse into "+N"; five fit one line of a desktop column. */
const ROW_FACES = 5;

/**
 * A schedule row's members as faces, never names (owner, 2026-10-26). Each face's tooltip names it;
 * screen readers get the names as text unless the row's title already says them.
 */
function RowFaces({ members, named = true }: { members: NewsMember[]; named?: boolean }) {
  if (members.length === 0) return null;
  const shown = members.length > ROW_FACES ? members.slice(0, ROW_FACES - 1) : members;
  return (
    <span className="ts-md-row__faces">
      <Faces members={shown} size={18} ring={false} />
      {shown.length < members.length ? <span className="ts-md-row__more" aria-hidden>+{members.length - shown.length}</span> : null}
      {named ? <span className="ts-sr-only">{memberNames(members)}</span> : null}
    </span>
  );
}

/** Today through the same date next month, one entry per JST day, events or not. */
function windowDays(days: ScheduleDay[], window: { start: number; end: number }) {
  const byDay = new Map(days.map((d) => [d.day, d]));
  const out: { day: string; index: number; entries: ScheduleEntry[] }[] = [];
  for (let at = window.start, index = 0; at < window.end; at += DAY_MS, index++) {
    const day = new Date(at + JST_MS).toISOString().slice(0, 10);
    out.push({ day, index, entries: byDay.get(day)?.entries ?? [] });
  }
  return out;
}

/** B · Feed: the artwork carries the colour; the page itself stays in the site's greys. */
export function FeedDesign({
  items,
  roster,
  links,
  now,
  locale,
  t,
}: {
  items: NewsItem[];
  roster: RosterMember[];
  /** itemKey/rosterKey → a related stream (birthday stream, the stream a post announces). */
  links: Map<string, StreamLink>;
  now: Date;
  locale: Locale;
  t: T;
}) {
  const { hero, days, window, reel } = matchDay(items, roster, now);
  const heroTo = hero ? target(links.get(itemKey(hero.item)), hero.item.sources[0]?.url) : null;
  const addLabel = t('news.addToCalendar');
  const newsCalendar = (moment: Parameters<typeof momentEvent>[0], href: string | undefined) =>
    googleCalendarUrl(momentEvent(moment, {
      title: newsText(moment.item.title, locale), summary: newsText(moment.item.summary, locale), closes: t('news.tagCloses'),
    }, calendarLinks(href, locale)));
  const md = (ms: number) => new Intl.DateTimeFormat(locale, { month: 'numeric', day: 'numeric', timeZone: 'Asia/Tokyo' }).format(new Date(ms));
  const weekday = new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'Asia/Tokyo' });

  const row = (entry: ScheduleEntry) => {
    if (entry.source === 'news' && entry.type === 'span') {
      // One day of an event that runs over several: a bar across its days, like a multi-day calendar event.
      const { item, span } = entry;
      const to = target(links.get(itemKey(item)), item.sources[0]?.url);
      const title = newsText(item.title, locale);
      const clock = span === 'start' ? item.startsAt! : span === 'end' ? item.endsAt! : null;
      const tag = span === 'start' ? t('news.tagStarts') : span === 'end' ? t('news.lastDay') : t('news.ongoingUntil', { date: md(Date.parse(item.endsAt!)) });
      return (
        <li key={`${item.id}-span-${entry.at}`} data-span={span}>
          <a className={`ts-md-row ts-md-row--span${to.stream ? ' is-stream' : ''}`} {...linkProps(to)}>
            <span className="ts-md-row__time">{clock && hasClock(clock, locale) ? formatTime(clock, locale) : t('news.allDay')}</span>
            <span className="ts-md-row__title">{title}</span>
            <span className="ts-md-row__meta">
              <span className="ts-md-row__tag">{tag}</span>
              <RowFaces members={item.members} />
            </span>
          </a>
          {/* Its first shown day and its last day carry the calendar link; the days between stay light. */}
          {span === 'continue' ? null : (
            <CalendarLink
              className="ts-md-row__cal"
              href={googleCalendarUrl(spanEvent(item, { title, summary: newsText(item.summary, locale) }, calendarLinks(to.href, locale)))}
              label={addLabel}
              name={title}
            />
          )}
        </li>
      );
    }
    if (entry.source === 'news') {
      const to = target(links.get(itemKey(entry.item)), entry.item.sources[0]?.url);
      const title = newsText(entry.item.title, locale);
      return (
        <li key={`${entry.item.id}-${entry.type}`}>
          <a className={`ts-md-row${to.stream ? ' is-stream' : ''}${entry.past ? ' is-past' : ''}`} {...linkProps(to)}>
            <span className="ts-md-row__time">{hasClock(entry.at, locale) ? formatTime(entry.at, locale) : t('news.allDay')}</span>
            <span className="ts-md-row__title">{title}</span>
            <span className="ts-md-row__meta">
              <span className="ts-md-row__tag">
                {to.stream ? <PlayIcon size={8} /> : null}
                {tagFor(entry.item, entry.type, t)}
                {entry.past ? ' ✓' : null}
              </span>
              <RowFaces members={entry.item.members} />
            </span>
          </a>
          <CalendarLink className="ts-md-row__cal" href={newsCalendar(entry, to.href)} label={addLabel} name={title} />
        </li>
      );
    }
    const stream = links.get(rosterKey(entry));
    // Without a birthday/anniversary stream the row opens the member's channel.
    const to = stream ? target(stream, undefined) : { href: `/channel/${entry.members[0]!.slug}`, stream: false, external: false };
    const label = rosterLabel(entry, locale, t);
    return (
      <li key={`${entry.type}-${entry.at}-${entry.members[0]!.slug}`}>
        <a className={`ts-md-row ts-md-row--${entry.type}${to.stream ? ' is-stream' : ''}`} {...linkProps(to)}>
          <span className="ts-md-row__time">{t('news.allDay')}</span>
          <span className="ts-md-row__title">{label}</span>
          <span className="ts-md-row__meta">
            <span className="ts-md-row__tag">
              {to.stream ? <PlayIcon size={8} /> : null}
              {entry.type === 'birthday' ? t('news.tagBirthday') : t('news.tagAnniversary')}
            </span>
            <RowFaces members={asFaces(entry.members, locale)} named={false} />
          </span>
        </a>
        <CalendarLink
          className="ts-md-row__cal"
          href={googleCalendarUrl(rosterEvent(entry, label, calendarLinks(to.href, locale)))}
          label={addLabel}
          name={label}
        />
      </li>
    );
  };

  const scheduleDays: ScheduleDayView[] = windowDays(days, window).map(({ day, index, entries }) => {
    const noon = Date.parse(`${day}T12:00:00+09:00`);
    return {
      day,
      date: md(noon),
      weekday: weekday.format(new Date(noon)),
      near: index === 0 ? t('news.today') : index === 1 ? t('news.startsTomorrow') : '',
      today: index === 0,
      count: entries.length,
      week: Math.floor(index / 7),
      list: entries.length ? <ol key={day}>{entries.map(row)}</ol> : null,
    };
  });

  return (
    <div className="ts-md">
      {hero ? (
        <section className="ts-md-hero" aria-label={t('news.nextUp')}>
          <div className="ts-md-hero__art">
            <Art item={hero.item} t={t} eager />
          </div>
          <div className="ts-md-hero__scrim" aria-hidden />
          <div className="ts-md-hero__panel">
            <p className="ts-md-label">
              <span>{t('news.nextUp')}</span>
              {heroTags(hero.item, hero.type, t).map((label) => (
                <span key={label}>{label}</span>
              ))}
            </p>
            <h2 className="ts-md-hero__title">{newsText(hero.item.title, locale)}</h2>
            <p className="ts-md-hero__sum">{newsText(hero.item.summary, locale)}</p>
            <div className="ts-md-hero__when">
              {hero.item.members.length ? (
                <span className="ts-md-roster">
                  <Faces members={hero.item.members} size={22} ring={false} />
                  {memberNames(hero.item.members)}
                </span>
              ) : null}
              <span>
                {formatDay(hero.at, locale)} {formatTime(hero.at, locale)} JST
              </span>
              <span className="ts-md-hero__left">
                {t('news.timeLeft')}
                <Countdown
                  at={hero.at}
                  serverNow={now.getTime()}
                  units={{ days: t('news.unitDays'), hours: t('news.unitHours'), mins: t('news.unitMins') }}
                />
              </span>
            </div>
            <div className="ts-md-hero__foot">
              {heroTo?.href ? (
                <a className={`ts-md-cta${heroTo.stream ? ' is-stream' : ''}`} {...linkProps(heroTo)}>
                  {heroTo.stream ? (
                    <>
                      <PlayIcon size={12} />
                      {t('news.watchStream')}
                    </>
                  ) : (
                    t('news.openOnX')
                  )}
                </a>
              ) : null}
              <CalendarLink
                className="ts-md-cta ts-md-cta--cal"
                href={newsCalendar(hero, heroTo?.href)}
                label={addLabel}
                name={newsText(hero.item.title, locale)}
                wide
              />
              <SourceLink item={hero.item} />
            </div>
            <LinkOuts outs={linkOuts(hero.item)} title={newsText(hero.item.title, locale)} t={t} className="ts-md-hero__outs" />
          </div>
        </section>
      ) : null}

      <Schedule
        heading={t('news.schedule')}
        // The days and row clocks are JST (Asia/Tokyo), not the viewer's zone: say so once, in the header.
        range={`${md(window.start)} – ${md(window.last)} · ${t('news.timesInJst')}`}
        days={scheduleDays}
        labels={{ month: t('news.monthView'), week: t('news.weekView'), empty: t('news.noEvents') }}
      />

      <section className="ts-md-posts" aria-label={t('news.latest')}>
        <h2 className="ts-md-h">{t('news.latest')}</h2>
        {reel.length === 0 ? <p className="ts-md-empty">{t('news.empty')}</p> : null}
        <PagedPosts label={t('clips.pagination')} itemIds={reel.map((item) => item.id)}>
          {reel.map((item) => {
            const source = item.sources[0];
            const when = whenLine(item, now, locale);
            const to = target(links.get(itemKey(item)), source?.url);
            const title = newsText(item.title, locale);
            const summary = newsText(item.summary, locale);
            const official = item.official ?? item.sources.some((s) => s.official);
            return (
              <li key={item.id}>
                {/* Each link keeps its own destination; the rest of the tile opens the full post. */}
                <PostTile
                  itemId={item.id}
                  className={`ts-md-post${to.stream ? ' is-stream' : ''}`}
                  title={title}
                  closeLabel={t('news.close')}
                  tile={
                    <>
                      <span className="ts-md-post__media">
                        <Art item={item} t={t} />
                      </span>
                      <span className="ts-md-post__body">
                        <span className="ts-md-post__kind">
                          {kindLabel(item.kind, t)}
                          {official ? (
                            <em>
                              <svg {...ICON} width="11" height="11" strokeWidth="3" aria-hidden="true">
                                <path d="M5 12.5l4.5 4.5L19 7.5" />
                              </svg>
                              {t('news.official')}
                            </em>
                          ) : null}
                          <small>{ago(postedAt(item), now, t)}</small>
                        </span>
                        <h3 className="ts-md-post__h">
                          <OpenPost>
                            <span className="ts-md-post__title">{title}</span>
                          </OpenPost>
                        </h3>
                        <span className="ts-md-post__sum">{summary}</span>
                        <span className="ts-md-post__foot">
                          {item.members.length ? (
                            <span className="ts-md-post__who">
                              <Faces members={item.members} size={18} ring={false} />
                              <span className="ts-md-post__names">
                                {item.members.map((m, i) => (
                                  <Fragment key={m.slug}>
                                    {i ? '・' : null}
                                    <a className="ts-md-post__member" href={`/channel/${m.slug}`}>{m.name}</a>
                                  </Fragment>
                                ))}
                              </span>
                            </span>
                          ) : null}
                          {when ? (
                            <span className="ts-md-post__when">
                              <CalendarIcon size={12} />
                              {when}
                            </span>
                          ) : null}
                          {source ? (
                            <a className="ts-md-post__src" href={source.url} target="_blank" rel="noopener noreferrer nofollow" aria-label={`${t('news.openOnX')}: @${source.handle}`}>
                              <XIcon />@{source.handle}
                              {item.sources.length > 1 ? <small>+{item.sources.length - 1}</small> : null}
                            </a>
                          ) : null}
                          {to.stream ? (
                            <a className="ts-md-post__watch" href={to.href}>
                              <PlayIcon size={9} />
                              {t('news.watchStream')}
                            </a>
                          ) : null}
                        </span>
                      </span>
                    </>
                  }
                  more={
                    <>
                      <LinkOuts outs={linkOuts(item)} title={title} t={t} className="ts-md-reader__outs" />
                      {item.sources.length ? (
                        <ul className="ts-md-reader__sources" aria-label={t('news.sources')}>
                          {item.sources.map((s) => (
                            <li key={s.url}>
                              <a href={s.url} target="_blank" rel="noopener noreferrer nofollow">
                                <span>@{s.handle}</span>
                                {s.official ? <em>{t('news.official')}</em> : null}
                                <small>{ago(s.postedAt, now, t)}</small>
                              </a>
                            </li>
                          ))}
                        </ul>
                      ) : null}
                    </>
                  }
                />
                {/* Beside the tile's own controls, over the bottom of its picture. */}
                <LinkOuts outs={linkOuts(item)} title={title} t={t} className="ts-md-post__out" />
              </li>
            );
          })}
        </PagedPosts>
      </section>
    </div>
  );
}
