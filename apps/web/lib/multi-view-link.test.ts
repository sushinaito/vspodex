import { describe, expect, it } from 'vitest';
import {
  isMultiViewLinkId,
  multiViewLinkFromId,
  multiViewLinkId,
  parseMultiViewLink,
  type MultiViewLink,
} from './multi-view-link';

const VIDEO = 'dQw4w9WgXcQ';
const yt = (videoId: string) => ({ ok: true, link: { platform: 'youtube', videoId } });
const twitch = (channel: string) => ({ ok: true, link: { platform: 'twitch', channel } });
const vod = (video: string) => ({ ok: true, link: { platform: 'twitch', video } });

describe('parseMultiViewLink', () => {
  it.each([
    `https://www.youtube.com/watch?v=${VIDEO}`,
    `https://youtube.com/watch?v=${VIDEO}&t=120s&si=abc`,
    `https://m.youtube.com/watch?v=${VIDEO}`,
    `https://youtu.be/${VIDEO}?si=share`,
    `https://www.youtube.com/live/${VIDEO}?feature=share`,
    `https://youtube.com/shorts/${VIDEO}`,
    `https://www.youtube-nocookie.com/embed/${VIDEO}`,
    `youtube.com/watch?v=${VIDEO}`,
    `<https://youtu.be/${VIDEO}>`,
    `【歌枠】Sunday Night https://youtu.be/${VIDEO} #vspo`,
    `https://vspodex.com/ja/watch/youtube/${VIDEO}`,
    `http://localhost:3000/watch/youtube/${VIDEO}`,
  ])('reads a YouTube video from %s', (input) => {
    expect(parseMultiViewLink(input)).toEqual(yt(VIDEO));
  });

  it.each([
    ['https://www.twitch.tv/Shibuyahal', 'shibuyahal'],
    ['twitch.tv/kato_junichi0817/', 'kato_junichi0817'],
    ['https://m.twitch.tv/stylishnoob4?sr=a', 'stylishnoob4'],
    ['https://www.twitch.tv/popout/sasatikk/chat?popout=', 'sasatikk'],
    ['https://www.twitch.tv/sasatikk/about', 'sasatikk'],
    ['https://player.twitch.tv/?channel=Sasatikk&parent=example.com', 'sasatikk'],
  ])('reads a Twitch channel from %s', (input, login) => {
    expect(parseMultiViewLink(input)).toEqual(twitch(login));
  });

  it.each([
    'https://www.twitch.tv/videos/2268512345',
    'https://www.twitch.tv/sasatikk/v/2268512345',
    'https://player.twitch.tv/?video=v2268512345&parent=example.com',
  ])('reads a Twitch VOD from %s', (input) => {
    expect(parseMultiViewLink(input)).toEqual(vod('2268512345'));
  });

  it('reports YouTube channel pages separately so the picker can explain', () => {
    for (const input of [
      'https://www.youtube.com/@TokinoSora',
      'https://www.youtube.com/@TokinoSora/live',
      'https://www.youtube.com/channel/UCp6993wxpyDPHUpavwDFqgg',
      'https://www.youtube.com/c/TokinoSora',
    ]) {
      expect(parseMultiViewLink(input)).toEqual({ ok: false, reason: 'channel' });
    }
    // A channel page earlier in share text does not hide a later video.
    expect(parseMultiViewLink(`https://youtube.com/@x https://youtu.be/${VIDEO}`)).toEqual(yt(VIDEO));
  });

  it.each([
    '',
    '   ',
    'hello',
    VIDEO, // bare IDs are ambiguous with Twitch logins
    `https://www.youtube.com/watch?v=${VIDEO}x`,
    'https://www.youtube.com/watch?v=short',
    'https://www.youtube.com/feed/subscriptions',
    `https://evil.example/embed/${VIDEO}`,
    `javascript:alert(1)//youtu.be/${VIDEO}`,
    `ftp://youtu.be/${VIDEO}`,
    'https://www.twitch.tv/directory/category/apex-legends',
    'https://www.twitch.tv/sasatikk/clip/SomeClipSlug',
    'https://clips.twitch.tv/SomeClipSlug',
    'https://www.twitch.tv/videos/abc',
    'https://www.twitch.tv/this_login_is_far_too_long_for_twitch',
    'https://www.twitch.tv/bad-login',
    'https://vspodex.com/watch/twitch/12345',
    'x'.repeat(2001),
  ])('rejects %s', (input) => {
    expect(parseMultiViewLink(input)).toEqual({ ok: false, reason: 'invalid' });
  });
});

describe('multi-view link ids', () => {
  const links: MultiViewLink[] = [
    { platform: 'youtube', videoId: 'a-b_c-d_e-F' },
    { platform: 'twitch', channel: 'shibuyahal' },
    { platform: 'twitch', video: '2268512345' },
  ];

  it('round-trips every source through its tile id', () => {
    for (const link of links) {
      const id = multiViewLinkId(link);
      expect(isMultiViewLinkId(id)).toBe(true);
      expect(multiViewLinkFromId(id)).toEqual(link);
    }
    expect(new Set(links.map(multiViewLinkId)).size).toBe(links.length);
  });

  it('revalidates stored ids instead of trusting them', () => {
    expect(isMultiViewLinkId('11111111-2222-3333-4444-555555555555')).toBe(false);
    expect(multiViewLinkFromId('11111111-2222-3333-4444-555555555555')).toBeNull();
    expect(multiViewLinkFromId('link-yt-short')).toBeNull();
    expect(multiViewLinkFromId('link-yt-"><script>')).toBeNull();
    expect(multiViewLinkFromId('link-tw-UpperCase')).toBeNull();
    expect(multiViewLinkFromId('link-twv-12ab')).toBeNull();
    expect(multiViewLinkFromId('link-other-x')).toBeNull();
  });
});
