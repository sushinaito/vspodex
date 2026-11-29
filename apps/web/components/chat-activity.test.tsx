// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/components/i18n-provider';
import type {
  ChatActivityEntry,
  ChatActivityLogView,
  ChatActivitySessionView,
} from '@/lib/chat/activity-shared';
import { ChatActivity } from './chat-activity';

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
    'aria-label'?: string;
  }) {
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
}));

const entry: ChatActivityEntry = {
  channelId: '11111111-1111-4111-8111-111111111111',
  slug: 'ema',
  displayName: '藍沢エマ / Aizawa Ema',
  avatarUrl: null,
  messageCount: 2,
  streamCount: 2,
};

function session(
  id: string,
  title: string,
  message: string,
): ChatActivitySessionView {
  return {
    streamId: id,
    title,
    platform: 'youtube',
    platformVideoId: `vid-${id}`,
    host: {
      slug: 'ema',
      displayName: '藍沢エマ / Aizawa Ema',
      avatarUrl: null,
    },
    latestAt: '2026-09-03T09:08:00.000Z',
    messages: [
      {
        id: `msg-${id}`,
        eventType: 'owner_message',
        message,
        amountMicros: null,
        currency: null,
        tsEmitted: '2026-09-03T09:08:00.000Z',
        tsOffsetSeconds: 12,
      },
    ],
  };
}

const initialLog: ChatActivityLogView = {
  channelId: entry.channelId,
  truncated: false,
  sessions: [
    session('s1', '【雑談】今週もお話ししませんか', 'こんにちは、短い挨拶です'),
    session(
      's2',
      '【原神】#66 魔神任務',
      'これはとても長い配信の途中で残したコメントで、一行に収まらない想定です',
    ),
  ],
};

describe('ChatActivity session expand', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  async function render() {
    await act(async () => {
      root.render(
        <I18nProvider locale="zh-Hant">
          <ChatActivity
            entries={[entry]}
            initialLog={initialLog}
            initialSlug={entry.slug}
            loadLog={async () => initialLog}
          />
        </I18nProvider>,
      );
    });
  }

  it('expands a collapsed visit when its header is clicked', async () => {
    await render();

    const toggle = container.querySelector<HTMLButtonElement>('.ts-fol-chat__sess-toggle');
    expect(toggle).toBeTruthy();

    await act(async () => {
      toggle?.click();
    });
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(container.textContent).not.toContain('こんにちは、短い挨拶です');
    expect(container.textContent).toContain('これはとても長い配信の途中で残したコメントで、一行に収まらない想定です');

    await act(async () => {
      toggle?.click();
    });
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('こんにちは、短い挨拶です');
  });

  it('toggles an individual message expansion state when its row is clicked', async () => {
    await render();

    // Line owns different state from the enclosing visit/session toggle.
    // These assertions cover that state and CSS hook, not rendered wrapping.
    const line = container.querySelector<HTMLLIElement>('.ts-fol-chat__line--clickable');
    expect(line?.getAttribute('aria-expanded')).toBe('false');
    expect(line?.classList.contains('is-expanded')).toBe(false);

    await act(async () => {
      line?.click();
    });
    expect(line?.getAttribute('aria-expanded')).toBe('true');
    expect(line?.classList.contains('is-expanded')).toBe(true);
  });

  it('formats raw YouTube :emoji-slug: shortcodes cleanly without altering timestamps or URLs', async () => {
    const emojiLog: ChatActivityLogView = {
      channelId: entry.channelId,
      truncated: false,
      sessions: [
        session('s-emoji', 'Test stream', 'やった :face-red-droopy-eyes: :_vspo_cheer: 1:23:45 https://example.com/a:b'),
      ],
    };
    await act(async () => {
      root.render(
        <I18nProvider locale="zh-Hant">
          <ChatActivity
            entries={[entry]}
            initialLog={emojiLog}
            initialSlug={entry.slug}
            loadLog={async () => emojiLog}
          />
        </I18nProvider>,
      );
    });
    const msg = container.querySelector('.ts-fol-chat__msg');
    expect(msg?.textContent).not.toContain(':face-red-droopy-eyes:');
    expect(msg?.textContent).not.toContain(':_vspo_cheer:');
    expect(msg?.textContent).toContain('1:23:45');
    expect(msg?.textContent).toContain('https://example.com/a:b');
    expect(msg?.querySelector('.ts-fol-chat__emote')).not.toBeNull();
  });

});
