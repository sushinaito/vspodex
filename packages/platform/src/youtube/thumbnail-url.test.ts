import { describe, expect, it } from 'vitest';
import { canonicalizeYoutubeThumbUrl } from './thumbnail-url';

describe('canonicalizeYoutubeThumbUrl', () => {
  it('rewrites numbered YouTube thumbnail hosts to i.ytimg.com', () => {
    expect(canonicalizeYoutubeThumbUrl('https://i1.ytimg.com/vi/xhvd7bZobN8/hqdefault.jpg'))
      .toBe('https://i.ytimg.com/vi/xhvd7bZobN8/hqdefault.jpg');
    expect(canonicalizeYoutubeThumbUrl('https://i2.ytimg.com/vi/ieVtv0uLMhM/hqdefault.jpg'))
      .toBe('https://i.ytimg.com/vi/ieVtv0uLMhM/hqdefault.jpg');
    expect(canonicalizeYoutubeThumbUrl('https://i4.ytimg.com/vi/abc/mqdefault.jpg'))
      .toBe('https://i.ytimg.com/vi/abc/mqdefault.jpg');
  });

  it('leaves the canonical host and unrelated URLs unchanged', () => {
    expect(canonicalizeYoutubeThumbUrl('https://i.ytimg.com/vi/abc/hqdefault.jpg'))
      .toBe('https://i.ytimg.com/vi/abc/hqdefault.jpg');
    expect(canonicalizeYoutubeThumbUrl('https://yt3.ggpht.com/foo=s88'))
      .toBe('https://yt3.ggpht.com/foo=s88');
    expect(canonicalizeYoutubeThumbUrl('https://example.com/i1.ytimg.com/trap.jpg'))
      .toBe('https://example.com/i1.ytimg.com/trap.jpg');
  });
});
