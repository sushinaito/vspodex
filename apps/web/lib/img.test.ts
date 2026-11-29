import { describe, expect, it } from 'vitest';
import { avatarAt, thumbAt } from './img';

describe('avatarAt', () => {
  it('returns null for missing inputs', () => {
    expect(avatarAt(null, 64)).toBeNull();
    expect(avatarAt(undefined, 64)).toBeNull();
    expect(avatarAt('', 64)).toBeNull();
  });

  it('rewrites the size for both YouTube avatar hosts and preserves trailing query parts', () => {
    expect(
      avatarAt('https://yt3.ggpht.com/foo=s800-c-k-c0x00ffffff-no-rj', 64),
    ).toBe('https://yt3.ggpht.com/foo=s64-c-k-c0x00ffffff-no-rj');
    expect(
      avatarAt('https://yt3.googleusercontent.com/abc=s240-c', 88),
    ).toBe('https://yt3.googleusercontent.com/abc=s88-c');
  });

  it('quantizes Twitch avatar sizes to the published ladder', () => {
    const cases: Array<[number, number]> = [
      [1, 28],
      [28, 28],
      [29, 50],
      [50, 50],
      [51, 70],
      [70, 70],
      [71, 150],
      [150, 150],
      [151, 300],
      [300, 300],
      [301, 600],
      [9999, 600],
    ];
    for (const [requested, served] of cases) {
      expect(
        avatarAt('https://static-cdn.jtvnw.net/jtv_user_pictures/abc-profile_image-300x300.png', requested),
      ).toBe(`https://static-cdn.jtvnw.net/jtv_user_pictures/abc-profile_image-${served}x${served}.png`);
    }
  });

  it('picks the smallest X profile-image variant that covers the size', () => {
    const cases: Array<[number, string]> = [
      [1, 'normal'],
      [48, 'normal'],
      [49, 'bigger'],
      [73, 'bigger'],
      [74, '200x200'],
      [200, '200x200'],
      [201, '400x400'],
      [999, '400x400'],
    ];
    for (const [requested, variant] of cases) {
      expect(avatarAt('https://pbs.twimg.com/profile_images/123/AbC-d_9_normal.jpg', requested))
        .toBe(`https://pbs.twimg.com/profile_images/123/AbC-d_9_${variant}.jpg`);
    }
    // Any stored variant can be resized, and the extension is kept.
    expect(avatarAt('https://pbs.twimg.com/profile_images/123/tok_400x400.png', 40))
      .toBe('https://pbs.twimg.com/profile_images/123/tok_normal.png');
  });

  it('returns the URL unchanged when the host is unrecognized', () => {
    expect(avatarAt('https://example.com/avatar.png', 64))
      .toBe('https://example.com/avatar.png');
  });
});

describe('thumbAt', () => {
  it('returns null for missing inputs', () => {
    expect(thumbAt(null, 'mq')).toBeNull();
    expect(thumbAt(undefined, 'maxres')).toBeNull();
  });

  it('swaps YouTube thumbnail variants', () => {
    expect(thumbAt('https://i.ytimg.com/vi/abc/hqdefault.jpg', 'mq'))
      .toBe('https://i.ytimg.com/vi/abc/mqdefault.jpg');
    expect(thumbAt('https://i.ytimg.com/vi/abc/maxresdefault.jpg', 'sd'))
      .toBe('https://i.ytimg.com/vi/abc/sddefault.jpg');
  });

  it('upgrades the bare /default.jpg form to the requested variant', () => {
    expect(thumbAt('https://i.ytimg.com/vi/abc/default.jpg', 'maxres'))
      .toBe('https://i.ytimg.com/vi/abc/maxresdefault.jpg');
  });

  it('preserves the _live suffix on YouTube thumbnails', () => {
    expect(thumbAt('https://i.ytimg.com/vi/abc/hqdefault_live.jpg', 'maxres'))
      .toBe('https://i.ytimg.com/vi/abc/maxresdefault_live.jpg');
    expect(thumbAt('https://i.ytimg.com/vi/abc/default_live.jpg', 'mq'))
      .toBe('https://i.ytimg.com/vi/abc/mqdefault_live.jpg');
  });

  it('rewrites Twitch preview sizes for each variant and preserves the file extension', () => {
    const sizes: Array<['mq' | 'hq' | 'sd' | 'maxres', string]> = [
      ['mq', '320x180'],
      ['hq', '480x270'],
      ['sd', '640x360'],
      ['maxres', '1280x720'],
    ];
    for (const [variant, expected] of sizes) {
      expect(thumbAt('https://static-cdn.jtvnw.net/previews-ttv/foo-1280x720.jpg', variant))
        .toBe(`https://static-cdn.jtvnw.net/previews-ttv/foo-${expected}.jpg`);
    }
    expect(thumbAt('https://static-cdn.jtvnw.net/previews-ttv/foo-640x360.PNG', 'hq'))
      .toBe('https://static-cdn.jtvnw.net/previews-ttv/foo-480x270.PNG');
  });

  it('picks the smallest X profile-image variant that covers the size', () => {
    const cases: Array<[number, string]> = [
      [1, 'normal'],
      [48, 'normal'],
      [49, 'bigger'],
      [73, 'bigger'],
      [74, '200x200'],
      [200, '200x200'],
      [201, '400x400'],
      [999, '400x400'],
    ];
    for (const [requested, variant] of cases) {
      expect(avatarAt('https://pbs.twimg.com/profile_images/123/AbC-d_9_normal.jpg', requested))
        .toBe(`https://pbs.twimg.com/profile_images/123/AbC-d_9_${variant}.jpg`);
    }
    // Any stored variant can be resized, and the extension is kept.
    expect(avatarAt('https://pbs.twimg.com/profile_images/123/tok_400x400.png', 40))
      .toBe('https://pbs.twimg.com/profile_images/123/tok_normal.png');
  });

  it('returns the URL unchanged when the host is unrecognized', () => {
    expect(thumbAt('https://example.com/thumb.jpg', 'mq'))
      .toBe('https://example.com/thumb.jpg');
  });

  it('canonicalizes numbered YouTube RSS hosts before swapping the variant', () => {
    // Atom feeds write i1–i4.ytimg.com; CSP img-src only allows i.ytimg.com.
    expect(thumbAt('https://i1.ytimg.com/vi/xhvd7bZobN8/hqdefault.jpg', 'hq'))
      .toBe('https://i.ytimg.com/vi/xhvd7bZobN8/hqdefault.jpg');
    expect(thumbAt('https://i2.ytimg.com/vi/ieVtv0uLMhM/mqdefault.jpg', 'hq'))
      .toBe('https://i.ytimg.com/vi/ieVtv0uLMhM/hqdefault.jpg');
  });
});
