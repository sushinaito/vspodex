import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/site-meta', () => ({ getSiteUrl: () => 'https://www.vspodex.app' }));
import robots from './robots';

// Google crawlers that also answer to the `Googlebot` token: with no group of
// their own they obey the Googlebot group before `*`.
const GOOGLEBOT_FALLBACK = ['Googlebot-Image', 'Googlebot-Video', 'Googlebot-News',
  'Google-InspectionTool', 'Google-CloudVertexBot'];

function policyFor(userAgent: string) {
  const { rules } = robots();
  if (!Array.isArray(rules)) throw new Error('Expected separate crawler groups');
  const named = (token: string) => rules.find((rule) =>
    [rule.userAgent].flat().some((agent) => agent?.toLowerCase() === token.toLowerCase()));
  const fallback = GOOGLEBOT_FALLBACK.some((token) => token.toLowerCase() === userAgent.toLowerCase())
    ? named('Googlebot') : undefined;
  return named(userAgent) ?? fallback ?? rules.find((rule) => rule.userAgent === '*');
}

describe('crawler access policy', () => {
  it('asks the costly bulk crawler to stop on every route', () => {
    expect(policyFor('Meta-ExternalAgent')?.disallow).toBe('/');
    expect(policyFor('Amazonbot')?.disallow).toBe('/');
  });

  it.each(['Googlebot', 'Bingbot', 'meta-externalfetcher', 'facebookexternalhit',
    'Facebot', 'Twitterbot', 'Discordbot', 'ChatGPT-User', 'Claude-User', 'Perplexity-User'])
  ('preserves the ordinary public search/preview policy for %s', (agent) => {
    const policy = policyFor(agent);
    expect(policy?.allow).toBe('/');
    expect(policy?.disallow).not.toContain('/watch');
    expect(policy?.disallow).not.toContain('/watch/');
    expect(policy?.disallow).not.toContain('/');
    expect(policy?.disallow).toContain('/api');
    expect(policy?.disallow).toContain('/streams?');
  });

  it.each(['*', 'Googlebot', 'Claude-SearchBot', 'OAI-SearchBot', 'PerplexityBot', 'Amzn-SearchBot', 'meta-webindexer'])
  ('keeps %s off the uncached search results page in every locale', (agent) => {
    const disallow = [policyFor(agent)?.disallow].flat();
    for (const path of ['/search', '/zh-Hant/search', '/zh-Hans/search', '/ja/search', '/en/search']) {
      expect(disallow).toContain(path);
    }
  });

  it.each(['*', 'Googlebot', 'meta-externalfetcher', 'facebookexternalhit', 'Claude-SearchBot', 'meta-webindexer'])
  ('keeps %s off the sign-in page and its ?next= variants', (agent) => {
    // /login lives only under app/(account): there are no locale variants.
    expect([policyFor(agent)?.disallow].flat()).toContain('/login');
  });

  it.each(['Claude-SearchBot', 'OAI-SearchBot', 'PerplexityBot', 'Amzn-SearchBot', 'meta-webindexer'])
  ('keeps AI-search indexer %s off uncached watch renders while repeating every public exclusion', (agent) => {
    // A crawler obeys only its most specific group, so the named group must
    // restate the wildcard exclusions or it would reopen /api and query twins.
    const policy = policyFor(agent);
    const wildcard = policyFor('*');
    expect([policy?.userAgent].flat()).toContain(agent);
    expect(policy?.allow).toBe('/');
    expect(policy?.disallow).toEqual(expect.arrayContaining([
      ...[wildcard?.disallow ?? []].flat(),
      '/watch/', '/en/watch/', '/ja/watch/', '/zh-Hant/watch/', '/zh-Hans/watch/',
    ]));
    expect(policy?.disallow).not.toContain('/');
    expect(policy?.disallow).not.toContain('/clips');
  });
});

// Google and Bing resolve a path against the longest matching rule; an allow
// wins a tie. `*` matches any run of characters and a trailing `$` anchors.
function allows(agent: string, path: string) {
  const policy = policyFor(agent);
  const matchLength = (patterns: string | string[] | undefined) =>
    Math.max(-1, ...[patterns ?? []].flat().map((pattern) => {
      const anchored = pattern.endsWith('$');
      const body = (anchored ? pattern.slice(0, -1) : pattern)
        .split('*')
        .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*');
      return new RegExp(`^${body}${anchored ? '$' : ''}`).test(path) ? pattern.length : -1;
    }));
  return matchLength(policy?.allow) >= matchLength(policy?.disallow);
}

describe('watch preview images', () => {
  // Each render composites a YouTube thumbnail into a PNG for ~1.5–3.5 s of
  // Worker CPU. From Nov 16, 2026 Googlebot fetched ~2–3.4K a day (66% of all
  // Worker CPU). Search engines already get the original thumbnail from the
  // page's VideoObject `thumbnailUrl`; the composite is for social cards.
  const images = [
    '/zh-Hant/watch/youtube/hFPHmt2fZFE/opengraph-image',
    '/zh-Hant/watch/youtube/hFPHmt2fZFE/twitter-image?0123456789abcdef',
    '/ja/watch/twitch/2600000000/opengraph-image?0123456789abcdef0123456789abcdef',
    '/en/watch/youtube/abc/twitter-image',
    '/zh-Hans/watch/youtube/abc/opengraph-image',
  ];

  it.each(['Googlebot', 'Googlebot-Image', 'bingbot'])
  ('keeps search crawler %s off the composited cards but not the pages', (agent) => {
    for (const path of images) expect(allows(agent, path), path).toBe(false);
    for (const path of ['/', '/watch/youtube/hFPHmt2fZFE', '/zh-Hant/watch/youtube/hFPHmt2fZFE',
      '/opengraph-image', '/brand/og-zh-Hant.png', '/brand/og-ja.png', '/brand/og-en.png',
      '/events', '/ja/events', '/clips', '/channel/abc']) {
      expect(allows(agent, path), path).toBe(true);
    }
  });

  it.each(['Googlebot', 'Googlebot-Image', 'bingbot'])
  ('restates every public exclusion for %s', (agent) => {
    expect([policyFor(agent)?.userAgent].flat()).toContain(agent);
    expect(policyFor(agent)?.disallow).toEqual(expect.arrayContaining([policyFor('*')?.disallow ?? []].flat()));
  });

  it.each(['*', 'Twitterbot', 'Discordbot', 'facebookexternalhit', 'Slackbot'])
  ('still lets link-preview fetcher %s read the cards', (agent) => {
    for (const path of images) expect(allows(agent, path), path).toBe(true);
  });

  it.each(['Googlebot-Video', 'Googlebot-News', 'Google-InspectionTool', 'Google-CloudVertexBot'])
  ('keeps Googlebot-token crawler %s on the unchanged public policy', (agent) => {
    const policy = policyFor(agent);
    expect([policy?.userAgent].flat()).toContain(agent);
    expect(policy?.allow).toBe('/');
    expect(policy?.disallow).toEqual(policyFor('*')?.disallow);
    for (const path of images) expect(allows(agent, path), path).toBe(true);
  });
});
