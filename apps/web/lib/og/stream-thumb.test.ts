import { describe, expect, it, vi } from 'vitest';
import { pickOgThumbnail } from './stream-thumb';

const YT = 'https://i.ytimg.com/vi/tn_yd32l4ZQ/hqdefault.jpg';
const YT_LIVE = 'https://i.ytimg.com/vi/lSR_WHbO9cE/hqdefault_live.jpg';
const TWITCH =
  'https://static-cdn.jtvnw.net/previews-ttv/live_user_foo-480x270.jpg';

// Typed with the args explicitly so `mock.calls[n][1]` stays inspectable —
// a bare `vi.fn(async () => …)` infers a zero-arg tuple.
const stub = (status: number) =>
  vi.fn(
    async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(null, { status }),
  );
const ok = () => stub(200);
const missing = () => stub(404);

describe('pickOgThumbnail', () => {
  it('returns null when there is no stored thumbnail', async () => {
    expect(await pickOgThumbnail(null, ok())).toBeNull();
    expect(await pickOgThumbnail(undefined, ok())).toBeNull();
    expect(await pickOgThumbnail('', ok())).toBeNull();
  });

  it('upgrades YouTube to maxresdefault when that variant exists', async () => {
    // The whole point of the module: hqdefault is 480x360 with the 16:9 frame
    // letterboxed inside it, which is what put black bars in every embed.
    const fetchImpl = ok();
    expect(await pickOgThumbnail(YT, fetchImpl)).toBe(
      'https://i.ytimg.com/vi/tn_yd32l4ZQ/maxresdefault.jpg',
    );
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({ method: 'HEAD' });
  });

  it('preserves the _live suffix when probing a live frame', async () => {
    expect(await pickOgThumbnail(YT_LIVE, ok())).toBe(
      'https://i.ytimg.com/vi/lSR_WHbO9cE/maxresdefault_live.jpg',
    );
  });

  it('falls back to hqdefault when maxresdefault 404s', async () => {
    expect(await pickOgThumbnail(YT, missing())).toBe(YT);
  });

  it('falls back to hqdefault when the probe throws or times out', async () => {
    const boom = vi.fn(async () => {
      throw new Error('ETIMEDOUT');
    });
    expect(await pickOgThumbnail(YT, boom)).toBe(YT);
  });

  it('rewrites Twitch to 1280x720 without probing', async () => {
    // Twitch publishes every preview size at 16:9, so a HEAD request would be
    // pure latency for no information.
    const fetchImpl = ok();
    expect(await pickOgThumbnail(TWITCH, fetchImpl)).toBe(
      'https://static-cdn.jtvnw.net/previews-ttv/live_user_foo-1280x720.jpg',
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    'https://static-cdn.jtvnw.net/cf_vods/d2nvs31859zcd8/archive/thumb/thumb0-1280x720.jpg',
    'https://static-cdn.jtvnw.net/cf_vods/d2nvs31859zcd8/archive/thumb/custom-480x270.png?version=1#frame',
    'https://STATIC-CDN.JTVNW.NET/cf_vods/archive/thumb0-1280x720.jpg',
  ])('uses the branded fallback for expiring Twitch VOD assets without probing: %s', async (url) => {
    const fetchImpl = ok();
    expect(await pickOgThumbnail(url, fetchImpl)).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    'https://example.com/cf_vods/archive/thumb.jpg',
    'https://static-cdn.jtvnw.net.example.com/cf_vods/archive/thumb.jpg',
    'https://static-cdn.jtvnw.net/cf_vods_backup/thumb.jpg',
    'https://example.com/thumb.png?source=/cf_vods/',
    'not-a-url',
  ])('does not discard unrelated thumbnail URLs: %s', async (url) => {
    const fetchImpl = ok();
    expect(await pickOgThumbnail(url, fetchImpl)).toBe(url);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('canonicalizes numbered RSS hosts before probing maxres', async () => {
    const fetchImpl = ok();
    expect(await pickOgThumbnail('https://i1.ytimg.com/vi/xhvd7bZobN8/hqdefault.jpg', fetchImpl)).toBe(
      'https://i.ytimg.com/vi/xhvd7bZobN8/maxresdefault.jpg',
    );
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
});
