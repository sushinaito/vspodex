import { describe, expect, it } from 'vitest';
import { oembedAuthorFrom } from './news-mcp';

// The shape publish.twitter.com/oembed returns (trimmed), for a real post from the 2026-10-08 dry run.
const real = {
  url: 'https://twitter.com/beni_yakumo/status/2103353967501791699',
  author_name: '八雲べに',
  author_url: 'https://twitter.com/beni_yakumo',
  html: '<blockquote class="twitter-tweet">…</blockquote>',
  type: 'rich',
};

describe('oembedAuthorFrom', () => {
  it("returns the post's real author handle", () => {
    expect(oembedAuthorFrom(real, '2103353967501791699')).toBe('beni_yakumo');
    expect(oembedAuthorFrom({ ...real, url: 'https://x.com/beni_yakumo/status/2103353967501791699', author_url: 'https://x.com/beni_yakumo/' }, '2103353967501791699')).toBe('beni_yakumo');
  });

  it('refuses an answer about another post', () => {
    expect(() => oembedAuthorFrom(real, '2106300724980408707')).toThrow('oEmbed returned another post');
    expect(() => oembedAuthorFrom({ ...real, url: 'https://twitter.com/beni_yakumo/status/12103353967501791699' }, '2103353967501791699')).toThrow('oEmbed returned another post');
  });

  it('refuses a missing, foreign or malformed author', () => {
    for (const author_url of [undefined, '', 'https://evil.example/Vspo77', 'https://twitter.com/Vspo77/status/1', 'https://twitter.com/has-dash', 'https://twitter.com/' + 'a'.repeat(16)]) {
      expect(() => oembedAuthorFrom({ ...real, author_url }, '2103353967501791699')).toThrow('oEmbed author missing');
    }
    expect(() => oembedAuthorFrom(null, '2103353967501791699')).toThrow();
    expect(() => oembedAuthorFrom('not json', '2103353967501791699')).toThrow();
  });
});
