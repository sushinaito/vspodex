'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';

/** Rows a desktop day column shows before it scrolls (owner, 2026-10-26). */
const CAP = 4;
/** How much of the next row shows under the last full one, so the column reads as scrollable. */
const PEEK = 26;

export interface ScheduleDayView {
  /** JST date, YYYY-MM-DD. */
  day: string;
  /** "10/9" */
  date: string;
  /** "金" / "Fri" */
  weekday: string;
  /** "今日" / "明日", else empty. */
  near: string;
  today: boolean;
  count: number;
  /** 0 for today and the six days after it, 1 for the week after, … */
  week: number;
  /** The day's rows, rendered on the server. */
  list: ReactNode;
}

/**
 * The schedule from today to the same date next month. Desktop shows this week
 * as seven columns; phones show a date strip and the picked day's events. The
 * month button shows every day. Server and first client render match (today,
 * week view), so the shared CDN page hydrates cleanly.
 *
 * On desktop a busy day would stretch its whole week row, so a column with more
 * than CAP events scrolls: CSS caps it at a fixed height until hydration, then
 * the height is measured to end just below the CAP-th row.
 */
export function Schedule({ heading, range, days, labels }: {
  heading: string;
  range: string;
  days: ScheduleDayView[];
  labels: { month: string; week: string; empty: string };
}) {
  const [picked, setPicked] = useState(0);
  const [month, setMonth] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const root = scroller.current;
    if (!root) return;
    const atEnd = (list: HTMLElement) => list.toggleAttribute('data-end', list.scrollTop + list.clientHeight >= list.scrollHeight - 1);
    const fit = () => {
      for (const list of root.querySelectorAll<HTMLElement>('.ts-md-day[data-more] ol')) {
        const next = list.children[CAP] as HTMLElement | undefined;
        // A hidden day (another week, a phone's unpicked day) has no layout; measure it once shown.
        if (!next || next.offsetParent === null) continue;
        list.style.setProperty('--cap', `${next.offsetTop + PEEK}px`);
        atEnd(list);
      }
    };
    const onScroll = (e: Event) => {
      if (e.target instanceof HTMLOListElement) atEnd(e.target);
    };
    fit();
    const resize = new ResizeObserver(fit);
    resize.observe(root);
    // Rows rewrap when the condensed font arrives.
    document.fonts?.ready.then(fit);
    // Scroll does not bubble; one capturing listener covers every column.
    root.addEventListener('scroll', onScroll, true);
    return () => {
      resize.disconnect();
      root.removeEventListener('scroll', onScroll, true);
    };
  }, [month]);

  return (
    <section className="ts-md-rail" data-mode={month ? 'month' : 'week'} aria-label={heading}>
      <div className="ts-md-rail__head">
        <h2 className="ts-md-h">{heading}</h2>
        <small className="ts-md-rail__range">{range}</small>
        <button type="button" className="ts-md-rail__mode" aria-pressed={month} onClick={() => setMonth((m) => !m)}>
          {month ? labels.week : labels.month}
        </button>
      </div>
      <div className="ts-md-strip" role="group" aria-label={heading}>
        {days.map((d, i) => (
          <button
            key={d.day}
            type="button"
            className="ts-md-strip__day"
            data-day={d.day}
            data-count={d.count}
            aria-pressed={i === picked}
            aria-label={`${d.near ? `${d.near} ` : ''}${d.date} (${d.weekday})`}
            onClick={() => {
              setPicked(i);
              setMonth(false);
            }}
          >
            <span className="ts-md-strip__wd">{d.weekday}</span>
            <b>{d.date.split('/')[1]}</b>
            <span className="ts-md-strip__dots" aria-hidden>
              {Array.from({ length: Math.min(d.count, 3) }, (_, j) => <i key={j} />)}
            </span>
          </button>
        ))}
      </div>
      <div className="ts-md-rail__scroll" ref={scroller}>
        {days.map((d, i) => (
          <section
            key={d.day}
            className="ts-md-day"
            data-day={d.day}
            data-week={d.week}
            data-picked={i === picked ? '' : undefined}
            data-today={d.today ? '' : undefined}
            data-empty={d.count ? undefined : ''}
            data-more={d.count > CAP ? '' : undefined}
          >
            <h3 className="ts-md-day__head">
              <b>{d.date}</b>
              <span>{d.weekday}</span>
              {d.near ? <em>{d.near}</em> : null}
            </h3>
            {d.count ? d.list : <p className="ts-md-day__none"><span>{labels.empty}</span></p>}
          </section>
        ))}
      </div>
    </section>
  );
}
