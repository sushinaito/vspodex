// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { UI_PREFS_STORAGE_KEY, writeUiPrefs } from '@/lib/preferences/ui-prefs';
import { ThemeScript } from './theme-script';
import { UiPrefsApplier } from './ui-prefs-applier';

// "Hide viewer counts" is one CSS rule keyed on <html data-hide-viewers>.
// The inline head script sets it before first paint (no flash of numbers);
// the applier keeps it in step with later changes.
const html = document.documentElement;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  localStorage.clear();
  html.removeAttribute('data-hide-viewers');
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  localStorage.clear();
  html.removeAttribute('data-hide-viewers');
  vi.unstubAllGlobals();
});
const runHeadScript = () => window.eval(ThemeScript().props.dangerouslySetInnerHTML.__html);

it('marks <html> before paint when the viewer hides viewer counts', () => {
  localStorage.setItem(UI_PREFS_STORAGE_KEY, JSON.stringify({ hideViewerCounts: true }));
  runHeadScript();
  expect(html.hasAttribute('data-hide-viewers')).toBe(true);
});

it('leaves <html> unmarked by default and survives malformed stored prefs', () => {
  runHeadScript();
  expect(html.hasAttribute('data-hide-viewers')).toBe(false);
  localStorage.setItem(UI_PREFS_STORAGE_KEY, '{not json');
  expect(runHeadScript).not.toThrow();
  expect(html.hasAttribute('data-hide-viewers')).toBe(false);
});

it('follows the preference after mount without a reload', async () => {
  await act(async () => root.render(<UiPrefsApplier />));
  expect(html.hasAttribute('data-hide-viewers')).toBe(false);
  await act(async () => { writeUiPrefs({ hideViewerCounts: true }); });
  expect(html.hasAttribute('data-hide-viewers')).toBe(true);
  await act(async () => { writeUiPrefs({ hideViewerCounts: false }); });
  expect(html.hasAttribute('data-hide-viewers')).toBe(false);
});

it('follows a change made in another tab, including clearing storage', async () => {
  await act(async () => root.render(<UiPrefsApplier />));
  localStorage.setItem(UI_PREFS_STORAGE_KEY, JSON.stringify({ hideViewerCounts: true, density: 'compact' }));
  await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key: UI_PREFS_STORAGE_KEY })); });
  expect(html.hasAttribute('data-hide-viewers')).toBe(true);
  expect(html.dataset.density).toBe('compact');
  localStorage.clear();
  await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key: null })); });
  expect(html.hasAttribute('data-hide-viewers')).toBe(false);
  expect(html.dataset.density).toBe('cozy');
});
