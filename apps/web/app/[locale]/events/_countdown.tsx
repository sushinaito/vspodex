'use client';

import { useEffect, useState } from 'react';

const pad2 = (n: number) => String(n).padStart(2, '0');

function parts(at: number, now: number) {
  const ms = Math.max(0, at - now);
  const hours = Math.floor(ms / 3_600_000);
  return { ms, days: Math.floor(hours / 24), hours: hours % 24, minutes: Math.floor((ms % 3_600_000) / 60_000) };
}

/**
 * The hero's days : hours : minutes. It renders the server's snapshot first
 * (the page is shared through the CDN, so hydration must match it), then
 * follows the visitor's clock without refetching the page, and stops at zero.
 */
export function Countdown({ at, serverNow, units }: { at: string; serverNow: number; units: { days: string; hours: string; mins: string } }) {
  const target = Date.parse(at);
  const [now, setNow] = useState(serverNow);
  const left = parts(target, now);
  const done = left.ms === 0;

  useEffect(() => {
    // The first tick follows hydration; each later one re-arms until zero.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      const current = Date.now();
      setNow(current);
      if (current < target) timer = setTimeout(tick, 15_000);
    };
    timer = setTimeout(tick, 0);
    return () => clearTimeout(timer);
  }, [target]);

  return (
    <div className="ts-md-clock" role="timer" data-state={done ? 'done' : 'running'}>
      {/* data-zero: the page hides "00 days" (and its colon) when under a day is left. */}
      <span data-zero={left.days === 0 ? '' : undefined}><b>{pad2(left.days)}</b><small>{units.days}</small></span>
      <i>:</i>
      <span><b>{pad2(left.hours)}</b><small>{units.hours}</small></span>
      <i>:</i>
      <span><b>{pad2(left.minutes)}</b><small>{units.mins}</small></span>
    </div>
  );
}
