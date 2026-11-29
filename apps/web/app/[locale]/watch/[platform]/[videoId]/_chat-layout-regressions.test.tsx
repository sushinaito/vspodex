// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/components/i18n-provider';
import { translate, type Locale, type TranslationKey } from '@/lib/i18n';
import { Chat } from './_chat';
import { ChatRestoreBar } from './_chat-controls';
import { WatchQuickActions } from './_quick-actions';
import { ExternalWatch } from './_external-watch';
import { clearMultiViewState } from './_multi-view-signals';
import { writeUiPrefs, type WatchDefault } from '@/lib/preferences/ui-prefs';

// Keep the actual chat/restore/controller and ExternalWatch composition;
// unrelated provider/network islands cannot call hosted services here.
vi.mock('./_chat-iframe', () => ({
  useChatParent: () => 'localhost', useChatTheme: () => ['dark', () => {}],
  ChatIframe: ({ stream }: { stream: { streamId: string } }) => <iframe title={stream.streamId} />,
}));
vi.mock('./_player-surface', () => ({ PlayerSurface: () => <iframe title="video" /> }));
vi.mock('./_description', () => ({ StreamDescription: () => null }));
vi.mock('@/components/stream-live-state', () => ({ StreamLiveState: () => null }));
vi.mock('@/components/live-stream-pills', () => ({ LiveStatusPill: () => null }));
// The phone shell's bar needs the app router, which this test does not mount.
vi.mock('@/components/header-back-button', () => ({ HeaderBackButton: () => null }));
vi.mock('@/lib/i18n-server', () => ({ tFor: (locale: Locale) => (key: TranslationKey, values?: Record<string, string | number>) => translate(locale, key, values) }));

const primary = { streamId: 'host', platform: 'youtube' as const, videoId: 'host-video', channelHandle: null, channelDisplayName: 'Host' };
const key = 'watch:chatCollapsed';
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  vi.restoreAllMocks();
  localStorage.clear();
  await act(async () => window.dispatchEvent(new StorageEvent('storage', { key: null, newValue: null })));
  await act(async () => root.unmount());
  clearMultiViewState('host');
  container.remove();
  vi.unstubAllGlobals();
});
async function renderControlledChat() {
  await act(async () => root.render(<I18nProvider locale="en"><div id="watch-shell">
    <WatchQuickActions hasChat /><ChatRestoreBar /><Chat primary={primary} collapsible />
  </div></I18nProvider>));
}
function expectCollapsed(value: boolean) {
  expect(container.querySelector('#watch-shell')!.classList.contains('chat-collapsed')).toBe(value);
  expect(!!container.querySelector('.ts-chat-restore')).toBe(value);
}
async function toggle(value: boolean) {
  await act(async () => container.querySelector<HTMLButtonElement>(`[aria-label="${value ? 'Hide' : 'Show'} chat"]`)!.click());
  expectCollapsed(value);
}

it.each(['read', 'write', 'remove'] as const)('keeps collapse and restore working when storage %s throws, including remount', async (failure) => {
  if (failure === 'remove') localStorage.setItem(key, '1');
  const method = failure === 'read' ? 'getItem' : failure === 'write' ? 'setItem' : 'removeItem';
  vi.spyOn(Storage.prototype, method).mockImplementation(() => { throw new Error('storage unavailable'); });
  await renderControlledChat();
  const iframe = container.querySelector('iframe');
  if (failure === 'remove') await toggle(false);
  await toggle(true);
  await toggle(false);
  expect(container.querySelector('iframe')).toBe(iframe);
  await toggle(true);
  await act(async () => root.render(null));
  await renderControlledChat();
  expectCollapsed(true);
  await toggle(false);
});

it('hydrates stored collapse and synchronizes cross-tab changes, clear and changes while unmounted', async () => {
  localStorage.setItem(key, '1');
  await renderControlledChat();
  expectCollapsed(true);
  await toggle(false);
  expect(localStorage.getItem(key)).toBeNull();
  localStorage.setItem(key, '1');
  await act(async () => window.dispatchEvent(new StorageEvent('storage', { key, newValue: '1' })));
  expectCollapsed(true);
  localStorage.clear();
  await act(async () => window.dispatchEvent(new StorageEvent('storage', { key: null, newValue: null })));
  expectCollapsed(false);
  await act(async () => root.render(null));
  localStorage.setItem(key, '1');
  await renderControlledChat();
  expectCollapsed(true);
});

it.each(['live', 'scheduled'] as const)('omits unsupported collapse in the actual %s ExternalWatch composition', async (status) => {
  await act(async () => root.render(<I18nProvider locale="en"><ExternalWatch locale="en" data={{
    kind: 'external', id: 'external', platform: 'youtube', platformVideoId: 'external-video',
    title: 'External stream', description: null, status, scheduledStartAt: null, actualStartAt: null,
    actualEndAt: null, thumbnailUrl: null, expiresAt: new Date('2099-01-01T00:00:00Z'), detectedViaStreamId: null,
    external: { id: 'guest', displayName: 'Guest', avatarUrl: null, channelUrl: null, platformHandle: null, platformChannelId: null },
  }} /></I18nProvider>));
  expect(container.querySelector('.ts-chat iframe')).not.toBeNull();
  expect(container.querySelector('[aria-label="Switch chat to light theme"]')).not.toBeNull();
  expect(container.querySelector('[aria-label="Hide chat"]')).toBeNull();
  expect(localStorage.getItem(key)).toBeNull();
});

// Settings page "Watch page" defaults: `last` keeps the remembered state;
// `on`/`off` apply at the start of every watch page visit.
it.each<[WatchDefault, string | null, boolean]>([
  ['last', '1', true],
  ['last', null, false],
  ['on', null, true],
  ['off', '1', false],
])('chat default %s with remembered %s starts collapsed=%s', async (watchChatCollapsed, remembered, collapsed) => {
  writeUiPrefs({ watchChatCollapsed });
  if (remembered !== null) localStorage.setItem(key, remembered);
  await renderControlledChat();
  expectCollapsed(collapsed);
});

it('re-applies a forced chat default on the next watch page visit', async () => {
  writeUiPrefs({ watchChatCollapsed: 'on' });
  await renderControlledChat();
  expectCollapsed(true);
  await toggle(false);
  await act(async () => root.render(null));
  await renderControlledChat();
  expectCollapsed(true);
});

it.each<[WatchDefault, string | null, boolean]>([
  ['last', '1', true],
  ['last', null, false],
  ['on', null, true],
  ['off', '1', false],
])('theater default %s with remembered %s starts in theater=%s', async (watchTheater, remembered, theater) => {
  writeUiPrefs({ watchTheater });
  if (remembered !== null) localStorage.setItem('watch:theaterMode', remembered);
  await renderControlledChat();
  expect(document.body.classList.contains('theater-mode')).toBe(theater);
  expect(container.querySelector('#watch-shell')!.classList.contains('theater-mode')).toBe(theater);
});

it('never lets a forced theater default overwrite the remembered layout', async () => {
  localStorage.setItem('watch:theaterMode', '1');
  writeUiPrefs({ watchTheater: 'off' });
  await renderControlledChat();
  expect(document.body.classList.contains('theater-mode')).toBe(false);
  // Late multi-view state re-runs the layout effect; it must not persist.
  await act(async () => window.dispatchEvent(new CustomEvent('watch:mv-state', { detail: { primaryStreamId: 'host', isAvailable: true, isActive: false, panelOpen: false, secondaryCount: 0, selectedCount: 0, secondaryLimit: 5, secondaryStreams: [] } })));
  await act(async () => root.render(null));
  expect(localStorage.getItem('watch:theaterMode')).toBe('1');
  writeUiPrefs({ watchTheater: 'last' });
  await renderControlledChat();
  expect(document.body.classList.contains('theater-mode')).toBe(true);
});
