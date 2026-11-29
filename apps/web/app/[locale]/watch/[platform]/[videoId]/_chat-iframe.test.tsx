import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { I18nProvider } from '@/components/i18n-provider';
import { ChatIframe, type ChatStream } from './_chat-iframe';

const youtubeStream: ChatStream = {
  streamId: 'yt-1',
  platform: 'youtube',
  videoId: 'dQw4w9WgXcQ',
  channelHandle: 'example',
  channelDisplayName: 'Example',
};

const twitchStream: ChatStream = {
  streamId: 'tw-1',
  platform: 'twitch',
  videoId: '12345',
  channelHandle: 'example',
  channelDisplayName: 'Example',
};

function render(stream: ChatStream, theme: 'dark' | 'light') {
  return renderToStaticMarkup(
    <I18nProvider locale="zh-Hant">
      <ChatIframe stream={stream} parent="localhost" theme={theme} />
    </I18nProvider>,
  );
}

describe('ChatIframe colour scheme', () => {
  it('pins color-scheme to light so YouTube light chat is not white-on-white', () => {
    const html = render(youtubeStream, 'light');
    expect(html).toContain('data-chat-theme="light"');
    expect(html).toMatch(/style="[^"]*color-scheme:light/);
    expect(html).toContain('youtube.com/live_chat?v=dQw4w9WgXcQ');
    expect(html).not.toContain('dark_theme=1');
  });

  it('keeps dark YouTube chat on a dark color-scheme plus dark_theme=1', () => {
    const html = render(youtubeStream, 'dark');
    expect(html).toContain('data-chat-theme="dark"');
    expect(html).toMatch(/style="[^"]*color-scheme:dark/);
    expect(html).toContain('dark_theme=1');
  });

  it('pins Twitch light chat the same way (no darkpopout, light color-scheme)', () => {
    const html = render(twitchStream, 'light');
    expect(html).toContain('data-chat-theme="light"');
    expect(html).toMatch(/style="[^"]*color-scheme:light/);
    expect(html).toContain('twitch.tv/embed/example/chat?parent=localhost');
    expect(html).not.toContain('darkpopout');
  });
});
