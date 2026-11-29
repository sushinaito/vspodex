// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/components/i18n-provider';
import { Chat } from './_chat';
import { clearMultiViewState, dispatchMultiViewState, type MultiViewSecondaryStream } from './_multi-view-signals';

vi.mock('./_chat-iframe', () => ({
  useChatParent: () => 'localhost',
  useChatTheme: () => ['dark'],
  ChatIframe: ({ stream }: { stream: { streamId: string } }) => <iframe title={stream.streamId} />,
}));
const primary = { streamId: 'host', platform: 'youtube' as const, videoId: 'host-video', channelHandle: null, channelDisplayName: 'Host' };
const guest = { ...primary, streamId: 'guest', videoId: 'guest-video', channelDisplayName: 'Guest' };
let container: HTMLDivElement;
let root: Root;
function publish(secondaries: MultiViewSecondaryStream[]) {
  dispatchMultiViewState({ primaryStreamId: 'host', isAvailable: true, isActive: secondaries.length > 0, panelOpen: false, secondaryCount: secondaries.length, secondaryLimit: 8, secondaryStreams: secondaries });
}
async function render() {
  await act(async () => root.render(<I18nProvider locale="en"><Chat primary={primary} /></I18nProvider>));
}
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  localStorage.clear();
  publish([]);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  clearMultiViewState('host');
  container.remove();
  vi.unstubAllGlobals();
});
it('loads only the host until multiview starts, then one distinct guest chat, and cleans up on exit', async () => {
  await render();
  const hostFrame = container.querySelector('iframe');
  expect(container.querySelectorAll('iframe')).toHaveLength(1);
  await act(async () => publish([guest]));
  expect([...container.querySelectorAll('iframe')].map((f) => f.title)).toEqual(['host', 'guest']);
  expect(container.querySelector('iframe')).toBe(hostFrame);
  await act(async () => publish([]));
  expect(container.querySelectorAll('iframe')).toHaveLength(1);
  expect(container.querySelector('iframe')).toBe(hostFrame);
});
it('persists the opt-out across remounts and restores two chats when enabled again', async () => {
  publish([guest]);
  await render();
  const toggle = () => container.querySelector<HTMLButtonElement>('.ts-chat-split-toggle')!;
  await act(async () => toggle().click());
  expect(localStorage.getItem('watch:chatSplit')).toBe('0');
  expect(container.querySelectorAll('iframe')).toHaveLength(1);
  await act(async () => root.render(null));
  await render();
  expect(container.querySelectorAll('iframe')).toHaveLength(1);
  await act(async () => toggle().click());
  expect(container.querySelectorAll('iframe')).toHaveLength(2);
  expect(localStorage.getItem('watch:chatSplit')).toBe('1');
});
