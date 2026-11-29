// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/components/i18n-provider';
import type { ChatActivityEntry } from '@/lib/chat/activity-shared';
import { PublicChatActivity } from './_public-chat-activity';

vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a>,
}));

const entries: ChatActivityEntry[] = [
  { channelId: '11111111-1111-4111-8111-111111111111', slug: 'ema', displayName: 'Ema', avatarUrl: null, messageCount: 2, streamCount: 1 },
  { channelId: '22222222-2222-4222-8222-222222222222', slug: 'beni', displayName: 'Beni', avatarUrl: null, messageCount: 1, streamCount: 1 },
];

let container: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

const ok = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));

async function render(path: string, initialSlug: string | null) {
  window.history.replaceState(null, '', path);
  await act(async () => {
    root.render(
      <I18nProvider locale="en">
        <PublicChatActivity initialSlug={initialSlug} />
      </I18nProvider>,
    );
  });
}

it('retries the rail once per Retry click after a failed load', async () => {
  fetchMock.mockReturnValueOnce(Promise.resolve(new Response('', { status: 503 })));
  await render('/en/channels/chat', 'retry-test');
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const retry = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Try again');
  expect(retry).toBeTruthy();

  fetchMock.mockReturnValueOnce(ok({ channels: entries, initialLog: null }));
  fetchMock.mockReturnValue(ok({ log: { channelId: entries[0]!.channelId, truncated: false, sessions: [] } }));
  await act(async () => retry!.click());
  const railCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes('initial='));
  expect(railCalls).toHaveLength(2);
  expect(container.querySelector('.ts-fol-chat')).toBeTruthy();
});

it('restores scope from the fragment with a single rail request, and mirrors the picked member in the path', async () => {
  fetchMock.mockReturnValueOnce(ok({ channels: entries, initialLog: null }));
  fetchMock.mockReturnValue(ok({ log: { channelId: entries[1]!.channelId, truncated: false, sessions: [] } }));
  await render('/en/channels/chat#scope=own', null);
  const railCalls = fetchMock.mock.calls.filter(([url]) => !String(url).includes('slug='));
  expect(railCalls).toHaveLength(1);
  expect(String(railCalls[0]![0])).toContain('scope=own');

  const beni = container.querySelector<HTMLButtonElement>('button[aria-label="Beni"]');
  await act(async () => beni!.click());
  expect(window.location.pathname).toBe('/en/channels/chat/beni');
  expect(window.location.hash).toBe('#scope=own');
});
