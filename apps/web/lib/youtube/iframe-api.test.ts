import { describe, expect, it, vi } from 'vitest';
import {
  callYouTubePlayer,
  isYouTubeOrigin,
  parseYouTubeEvent,
  postYouTubeCommand,
  type YouTubeIframePlayer,
} from './iframe-api';

describe('isYouTubeOrigin', () => {
  it('accepts both embed hosts', () => {
    expect(isYouTubeOrigin('https://www.youtube.com')).toBe(true);
    expect(isYouTubeOrigin('https://www.youtube-nocookie.com')).toBe(true);
  });

  it('rejects other origins', () => {
    expect(isYouTubeOrigin('https://youtube.com')).toBe(false);
    expect(isYouTubeOrigin('https://evil.example')).toBe(false);
    expect(isYouTubeOrigin('')).toBe(false);
  });
});

describe('parseYouTubeEvent', () => {
  it('parses command/info JSON strings', () => {
    expect(parseYouTubeEvent('{"event":"infoDelivery","info":{"currentTime":12}}')).toEqual({
      event: 'infoDelivery',
      info: { currentTime: 12 },
    });
  });

  it('passes through object payloads', () => {
    const data = { event: 'onReady' };
    expect(parseYouTubeEvent(data)).toBe(data);
  });

  it('returns null for invalid JSON or non-objects', () => {
    expect(parseYouTubeEvent('{')).toBeNull();
    expect(parseYouTubeEvent('not-json')).toBeNull();
    expect(parseYouTubeEvent(null)).toBeNull();
    expect(parseYouTubeEvent(12)).toBeNull();
  });
});

describe('callYouTubePlayer', () => {
  it('invokes a present method and reports success', () => {
    const playVideo = vi.fn();
    const player = { playVideo } as unknown as YouTubeIframePlayer;
    expect(callYouTubePlayer(player, 'playVideo')).toBe(true);
    expect(playVideo).toHaveBeenCalledOnce();
  });

  it('returns false when the player or method is missing', () => {
    expect(callYouTubePlayer(null, 'playVideo')).toBe(false);
    expect(callYouTubePlayer({} as YouTubeIframePlayer, 'playVideo')).toBe(false);
  });

  it('swallows Android WebView Java-bridge failures from YT.Player methods', () => {
    const player = {
      pauseVideo: () => {
        throw new Error('Error invoking postMessage: Java object is gone');
      },
    } as unknown as YouTubeIframePlayer;
    expect(callYouTubePlayer(player, 'pauseVideo')).toBe(false);
  });
});

describe('postYouTubeCommand', () => {
  it('posts a command envelope to the iframe', () => {
    const postMessage = vi.fn();
    const iframe = { contentWindow: { postMessage } } as unknown as HTMLIFrameElement;
    postYouTubeCommand(iframe, 'seekTo', [12, true]);
    expect(postMessage).toHaveBeenCalledWith(
      JSON.stringify({ event: 'command', func: 'seekTo', args: [12, true] }),
      '*',
    );
  });

  it('no-ops when the iframe has no contentWindow', () => {
    expect(() => postYouTubeCommand(null, 'playVideo')).not.toThrow();
  });

  it('swallows Android WebView Java-bridge postMessage failures', () => {
    const iframe = {
      contentWindow: {
        postMessage: () => {
          throw new Error('Error invoking postMessage: Java object is gone');
        },
      },
    } as unknown as HTMLIFrameElement;
    expect(() => postYouTubeCommand(iframe, 'playVideo')).not.toThrow();
  });
});
