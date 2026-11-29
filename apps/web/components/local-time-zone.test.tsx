// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/components/i18n-provider';
import { writeUiPrefs } from '@/lib/preferences/ui-prefs';
import { LocalTime, SSR_TIME_ZONE, formatLocalTime } from './local-time';

// 12:00Z = 21:00 JST.
const at = new Date('2026-09-02T12:00:00Z');
const local = formatLocalTime(at, 'time', 'en', undefined);
const jst = formatLocalTime(at, 'time', 'en', SSR_TIME_ZONE);

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  localStorage.clear();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});
const render = () => act(async () => root.render(
  <I18nProvider locale="en"><LocalTime date={at} mode="time" /></I18nProvider>,
));

it('shows the viewer\'s own time zone by default', async () => {
  await render();
  expect(host.textContent).toBe(local);
});

it('keeps Japan time after hydration when the viewer chose it', async () => {
  writeUiPrefs({ timeZone: 'jst' });
  await render();
  expect(host.textContent).toBe(jst);
});

it('switches already-rendered times when the preference changes', async () => {
  await render();
  await act(async () => { writeUiPrefs({ timeZone: 'jst' }); });
  expect(host.textContent).toBe(jst);
  await act(async () => { writeUiPrefs({ timeZone: 'local' }); });
  expect(host.textContent).toBe(local);
});
