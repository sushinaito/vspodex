// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Countdown } from './_countdown';

const units = { days: 'd', hours: 'h', mins: 'm' };
const SERVER_NOW = Date.parse('2026-10-08T12:00:00Z');
const AT = '2026-10-08T14:01:30Z'; // 2 h 1 min 30 s after the server render
let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const digits = () => [...host.querySelectorAll('b')].map((b) => b.textContent).join(':');
const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

it('renders the server snapshot on the server, so hydration matches', () => {
  const html = renderToString(<Countdown at={AT} serverNow={SERVER_NOW} units={units} />);
  expect(html).toContain('<b>00</b>');
  expect(html).toContain('<b>02</b>');
  expect(html).toContain('<b>01</b>');
});

it('counts down from the browser clock and stops at zero', async () => {
  // The visitor opens the tab a minute after the CDN rendered the page.
  vi.setSystemTime(SERVER_NOW + 60_000);
  await act(async () => root.render(<Countdown at={AT} serverNow={SERVER_NOW} units={units} />));
  await advance(0);
  expect(digits()).toBe('00:02:00');
  await advance(60_000);
  expect(digits()).toBe('00:01:59');
  await advance(2 * 3_600_000);
  expect(digits()).toBe('00:00:00');
  expect(host.querySelector('[role="timer"]')?.getAttribute('data-state')).toBe('done');
  expect(vi.getTimerCount()).toBe(0);
});

it('marks a leading zero day count so the page can drop "00 days"', () => {
  const host = document.createElement('div');
  host.innerHTML = renderToString(<Countdown at={AT} serverNow={SERVER_NOW} units={units} />);
  const [days, hours] = [...host.querySelectorAll('[role="timer"] > span')];
  expect(days?.getAttribute('data-zero')).toBe('');
  expect(hours?.hasAttribute('data-zero')).toBe(false);
  const later = document.createElement('div');
  later.innerHTML = renderToString(<Countdown at="2026-10-10T14:01:30Z" serverNow={SERVER_NOW} units={units} />);
  expect(later.querySelector('[role="timer"] > span')?.hasAttribute('data-zero')).toBe(false);
});
