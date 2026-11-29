// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatHighlights, NotableEvent } from '@/lib/chat/highlights-shared';
import { ChatHighlightsPanel } from './_chat-highlights-panel';

vi.mock('next/link', () => ({
  default: function MockLink({
    href,
    children,
    prefetch: _prefetch,
    ...rest
  }: {
    href: string;
    children: ReactNode;
    prefetch?: boolean;
    className?: string;
  }) {
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
}));

const merchUrl = 'https://store.vspo.jp/products/aizawaema-ani5th';

function event(overrides: Partial<NotableEvent> = {}): NotableEvent {
  return {
    id: 'evt-1',
    eventType: 'owner_message',
    authorDisplayName: '藍沢エマ / Aizawa Ema',
    authorPhotoUrl: null,
    authorChannel: {
      slug: 'ema',
      displayName: '藍沢エマ / Aizawa Ema',
      avatarUrl: null,
    },
    isOwner: true,
    isModerator: false,
    message: `5周年記念グッズ：\n${merchUrl}`,
    messageParts: null,
    stickerUrl: null,
    amountMicros: null,
    currency: null,
    bodyBackgroundColor: null,
    tsEmitted: new Date('2026-08-31T00:41:40.000Z'),
    tsOffsetSeconds: 2500,
    ...overrides,
  };
}

const data: ChatHighlights = {
  state: {
    status: 'completed',
    mode: 'replay',
    totalMessagesSeen: 40,
    uniqueChattersSeen: 4,
    peakMessagesPerMinute: 2,
    scTotalsByCurrency: { JPY: 196_000_000 },
    eventsPersisted: 2,
    paidEventCount: 1,
  },
  rosterAppearances: [],
  notableEvents: [
    event(),
    event({
      id: 'evt-sc',
      eventType: 'superchat',
      authorDisplayName: '藍沢エマ / Aizawa Ema',
      authorChannel: null,
      isOwner: false,
      message: `ありがとう ${merchUrl}`,
      amountMicros: 10_000_000_000,
      currency: 'JPY',
      tsOffsetSeconds: 2 * 3600 + 41 * 60 + 40,
    }),
  ],
};

describe('ChatHighlightsPanel dense-row expand', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    window.localStorage.clear();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  async function render(tab: 'mods' | 'sc') {
    window.localStorage.setItem('ts-chat-hl-tab', tab);
    await act(async () => {
      root.render(
        <ChatHighlightsPanel
          data={data}
          monitor={null}
          platform="youtube"
          platformVideoId="fixture"
          locale="zh-Hant"
          streamStatus="ended"
          actualStartAtIso="2026-08-31T00:00:00.000Z"
          actualEndAtIso="2026-08-31T03:12:00.000Z"
        />,
      );
    });
  }

  it.each(['mods', 'sc'] as const)(
    'keeps the expanded %s body open when the message is clicked so the URL stays selectable',
    async (tab) => {
      await render(tab);

      const head = host.querySelector<HTMLDivElement>('.ts-chat-hl__row-head');
      expect(head?.getAttribute('aria-expanded')).toBe('false');
      expect(host.querySelector('.ts-chat-hl__msg-full')).toBeNull();

      await act(async () => {
        head?.click();
      });
      expect(head?.getAttribute('aria-expanded')).toBe('true');
      const body = host.querySelector<HTMLDivElement>('.ts-chat-hl__msg-full');
      expect(body).not.toBeNull();
      const link = body?.querySelector<HTMLAnchorElement>(`a.ts-chat-hl__msg-link[href="${merchUrl}"]`);
      expect(link?.getAttribute('target')).toBe('_blank');
      expect(link?.getAttribute('rel')).toContain('noopener');

      await act(async () => {
        body?.click();
      });
      expect(head?.getAttribute('aria-expanded')).toBe('true');
      expect(host.querySelector('.ts-chat-hl__msg-full')).not.toBeNull();

      await act(async () => {
        link?.click();
      });
      expect(head?.getAttribute('aria-expanded')).toBe('true');

      await act(async () => {
        head?.click();
      });
      expect(head?.getAttribute('aria-expanded')).toBe('false');
      expect(host.querySelector('.ts-chat-hl__msg-full')).toBeNull();
    },
  );
});

describe('ChatHighlightsPanel narrow-row CSS contract', () => {
  it('retains wrapping, nonshrinking controls and horizontal overflow containment', () => {
    // PR #1197 reproduced timestamp clipping in a 320px panel. These inspect
    // the stylesheet contract; jsdom cannot prove the resulting layout fits.
    const css = readFileSync('app/globals.css', 'utf8');
    expect(cssRule(css, '.ts-chat-hl__row-head')).toMatch(/flex-wrap:\s*wrap/);
    expect(cssRule(css, '.ts-chat-hl__name')).toMatch(/flex-shrink:\s*0/);
    expect(cssRule(css, '.ts-chat-hl__amt')).toMatch(/flex-shrink:\s*0/);
    expect(cssRule(css, '.ts-chat-hl__time')).toMatch(/flex-shrink:\s*0/);
    expect(cssRule(css, '.ts-chat-hl__list')).toMatch(/overflow:\s*hidden\s+auto/);
  });
});

function cssRule(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]+)\\}`));
  if (!match?.[1]) throw new Error(`missing ${selector} rule`);
  return match[1];
}
