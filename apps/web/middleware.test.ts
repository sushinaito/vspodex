import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import { middleware } from './middleware';
import { unstable_getResponseFromNextConfig } from 'next/experimental/testing/server';
import type { Header } from 'next/dist/lib/load-custom-routes';
import { buildTempUncacheCdnHeaders, TEMP_UNCACHE_CDN_CACHE_CONTROL, TEMP_UNCACHE_CDN_ROUTES } from './lib/cdn-temp-uncache-headers.mjs';
import { updateSession } from './lib/supabase/middleware';
import { cachedPublicResponse } from './cloudflare/response-cache.mjs';

vi.mock('./lib/supabase/middleware', () => ({ updateSession: vi.fn() }));

beforeEach(() => {
  vi.stubEnv('VSPODEX_DOMAIN_REDIRECTS', '0');
  vi.stubEnv('WEB_QUOTA_SAVINGS_ENABLED', '0');
  vi.clearAllMocks();
  vi.mocked(updateSession).mockResolvedValue(NextResponse.next());
});

describe('opt-in public subtitle reads', () => {
  it.each(['', 'sb-test-auth-token.0=session'])(
    'bypasses Auth and cookie writes with cookie=%s', async (cookie) => {
      vi.stubEnv('WEB_QUOTA_SAVINGS_ENABLED', '1');
      for (const path of ['/api/subtitles/youtube/video', '/api/subtitles/twitch/123?revision=old']) {
        const response = await middleware(request(path, 'GET', cookie));
        expect(updateSession).not.toHaveBeenCalled();
        expect(response.cookies.getAll()).toEqual([]);
        expect(response.headers.get('x-middleware-next')).toBe('1');
      }
    },
  );

  it.each([
    ['POST', '/api/subtitles/youtube/video'],
    ['HEAD', '/api/subtitles/youtube/video'],
    ['GET', '/api/subtitles/youtube/video/feedback'],
    ['GET', '/api/subtitles/other/video'],
    ['POST', '/api/watch-progress'],
  ])('retains Auth for %s %s', async (method, path) => {
    vi.stubEnv('WEB_QUOTA_SAVINGS_ENABLED', '1');
    await middleware(request(path, method));
    expect(updateSession).toHaveBeenCalledTimes(1);
  });

  it.each(['0', '', 'true'])('restores the baseline for flag=%s', async (flag) => {
    vi.stubEnv('WEB_QUOTA_SAVINGS_ENABLED', flag);
    await middleware(request('/api/subtitles/youtube/video'));
    expect(updateSession).toHaveBeenCalledTimes(1);
  });
});
afterEach(() => vi.unstubAllEnvs());

function request(path: string, method = 'GET', cookie = 'sb-test-auth-token.0=session') {
  return new NextRequest(`https://example.test${path}`, { method, headers: { cookie } });
}

describe('dedicated reviewer consent middleware',()=>{
  it.each(['GET','POST'])('leaves exact%s consent Auth and OFF gating to the route',async method=>{
    for(const cookie of ['', 'sb-test-auth-token.0=session']){
      const response=await middleware(request('/auth/reviewer-consent?authorization_id=fixture',method,cookie));
      expect(updateSession).not.toHaveBeenCalled();expect(response.cookies.getAll()).toEqual([]);
      expect(response.headers.get('x-middleware-next')).toBe('1');expect(response.headers.get('x-middleware-rewrite')).toBeNull();
    }
  });
  it.each([['HEAD','/auth/reviewer-consent'],['PUT','/auth/reviewer-consent'],['GET','/auth/reviewer-consent/extra'],['POST','/auth/reviewer-consent-extra'],['GET','/auth/callback']])('retains ordinary middleware Auth for%s %s',async(method,path)=>{
    const req=request(path,method);await middleware(req);expect(updateSession).toHaveBeenCalledWith(req);
  });
});

describe('public stream preview middleware', () => {
  it.each(['GET', 'HEAD'])('keeps %s PNG responses cacheable without auth or locale cookies', async (method) => {
    for (const locale of ['zh-Hant', 'zh-Hans', 'en', 'ja']) {
      for (const platform of ['youtube', 'twitch']) {
        for (const image of ['opengraph-image', 'twitter-image']) {
          for (const cookie of ['', 'sb-test-auth-token.0=session']) {
            const response = await middleware(request(`/${locale}/watch/${platform}/fixture/${image}?70483d7f07cb9d56`, method, cookie));
            expect(response.headers.get('set-cookie')).toBeNull();
            expect(response.headers.get('x-middleware-next')).toBe('1');
            expect(response.headers.get('x-middleware-rewrite')).toBeNull();
          }
        }
      }
    }
    expect(updateSession).not.toHaveBeenCalled();
  });

  it.each([
    ['POST', '/en/watch/youtube/id/opengraph-image'],
    ['GET', '/en/watch/youtube/id'],
    ['GET', '/en/watch/youtube/id/opengraph-image/edit'],
    ['GET', '/en/watch/youtube/id/twitter-image-extra'],
    ['GET', '/en/watch/other/id/opengraph-image'],
    ['GET', '/fr/watch/youtube/id/opengraph-image'],
    ['GET', '/settings'],
  ])('keeps session handling for %s %s', async (method, path) => {
    const req = request(path, method);
    await middleware(req);
    expect(updateSession).toHaveBeenCalledWith(req);
  });
});

describe('public YouTube comment reads', () => {
  it.each(['', 'sb-test-auth-token.0=session'])('does not refresh Auth or stamp cookies: %s', async cookie => {
    const response = await middleware(request('/api/youtube/comments/abcdefghijk?order=time', 'GET', cookie));
    expect(updateSession).not.toHaveBeenCalled();
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('x-middleware-next')).toBe('1');
  });
  it.each([
    ['POST', '/api/youtube/comments/abcdefghijk'],
    ['GET', '/api/youtube/comments/abcdefghijk/moderation'],
    ['GET', '/api/youtube/comments-extra/abcdefghijk'],
  ])('keeps Auth for neighboring or write routes: %s %s', async (method, path) => {
    await middleware(request(path, method));
    expect(updateSession).toHaveBeenCalledTimes(1);
  });
});

describe('public stream polling middleware', () => {
  it.each([
    '/api/stream/youtube/video/snapshot',
    '/api/stream/twitch/123/snapshot',
    '/api/stream/youtube/video/highlights',
    '/api/stream/youtube/video/snapshot?refresh=1',
  ])('does not refresh auth or set cookies for GET %s', async (path) => {
    const response = await middleware(request(path));
    expect(updateSession).not.toHaveBeenCalled();
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('x-middleware-next')).toBe('1');
  });

  it('does not stamp a locale cookie on an anonymous data request', async () => {
    const response = await middleware(request('/api/stream/youtube/video/snapshot', 'GET', ''));
    expect(updateSession).not.toHaveBeenCalled();
    expect(response.cookies.getAll()).toEqual([]);
  });

  it.each([
    ['POST', '/api/stream/youtube/video/snapshot'],
    ['GET', '/api/stream/youtube/video/progress'],
    ['GET', '/api/stream/youtube/video/snapshot-extra'],
    ['GET', '/api/stream/youtube/video/snapshot/edit'],
    ['GET', '/api/stream/other/video/snapshot'],
    ['GET', '/api/admin/snapshot'],
    ['GET', '/settings'],
  ])('keeps the existing auth refresh for %s %s', async (method, path) => {
    const req = request(path, method);
    await middleware(req);
    expect(updateSession).toHaveBeenCalledTimes(1);
    expect(updateSession).toHaveBeenCalledWith(req);
  });

  it('still rewrites public pages to their locale', async () => {
    const response = await middleware(request('/channels', 'GET', 'ts-locale=en'));
    expect(response.headers.get('x-middleware-rewrite')).toBe('https://example.test/en/channels');
    expect(updateSession).not.toHaveBeenCalled();
  });
});

describe('VspoDex domain cutover', () => {
  it.each(['GET', 'HEAD'])('redirects legacy %s links before Auth or locale work', async (method) => {
    vi.stubEnv('VSPODEX_DOMAIN_REDIRECTS', '1');
    const req = new NextRequest('https://tsubaki-sable.vercel.app/watch/youtube/abc?t=90&name=%E7%B4%AB', {
      method,
      headers: { cookie: 'sb-test-auth-token.0=session; ts-locale=ja' },
    });
    const response = await middleware(req);
    expect(response.status).toBe(308);
    expect(response.headers.get('location')).toBe('https://www.vspodex.app/watch/youtube/abc?t=90&name=%E7%B4%AB');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('x-middleware-rewrite')).toBeNull();
    expect(updateSession).not.toHaveBeenCalled();
  });

  it.each([
    ['GET', '/auth/callback?code=old-pkce&next=%2Fmusic'],
    ['POST', '/api/internal/revalidate'],
    ['GET', '/api/websub/youtube/channel'],
    ['GET', '/api/stream/youtube/abc/snapshot'],
    ['POST', '/settings'],
    ['POST', '/music'],
  ])('leaves %s %s on the original host', async (method, path) => {
    vi.stubEnv('VSPODEX_DOMAIN_REDIRECTS', '1');
    const response = await middleware(new NextRequest(`https://tsubaki-sable.vercel.app${path}`, { method }));
    expect(response.headers.get('location')).toBeNull();
  });

  it.each([
    'www.vspodex.app',
    'tsubaki-git-staging-example-projects.vercel.app',
    'tsubaki-unique-preview-example-projects.vercel.app',
    'tsubaki-sable.vercel.app.evil.test',
    'localhost:3107',
  ])('keeps %s usable without a redirect loop', async (host) => {
    vi.stubEnv('VSPODEX_DOMAIN_REDIRECTS', '1');
    const response = await middleware(new NextRequest(`https://${host}/channels`));
    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get('x-middleware-rewrite')).toContain('/channels');
  });

  it('leaves old links usable before cutover or after disabling the flag', async () => {
    const response = await middleware(new NextRequest('https://tsubaki-sable.vercel.app/channels'));
    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get('x-middleware-rewrite')).toContain('tsubaki-sable.vercel.app/');
  });
});

describe('published language entry pages', () => {
  const paths = ['', '/channels', '/category', '/streams', '/streams/upcoming', '/music', '/events'];
  it.each(['zh-Hant', 'ja', 'en'].flatMap((locale) => paths.map((path) => `/${locale}${path}`)))(
    'keeps %s in its explicit language without Auth refresh or Set-Cookie', async (path) => {
      for (const cookie of ['', 'ts-locale=zh-Hans; sb-test-auth-token.0=session']) {
        const response = await middleware(request(path, 'GET', cookie));
        expect(response.headers.get('x-middleware-next')).toBe('1');
        expect(response.headers.get('set-cookie')).toBeNull();
        expect(updateSession).not.toHaveBeenCalled();
      }
    },
  );

  // /events joined the entry list, but its writes (chrome Server Actions post
  // to the current URL) keep the Auth path they had before (#1576).
  it.each(['/ja/events', '/en/events', '/zh-Hant/events'])(
    'retains Auth refresh for POST %s', async (path) => {
      await middleware(request(path, 'POST'));
      expect(updateSession).toHaveBeenCalledTimes(1);
    },
  );

  // Adding /events must not change how the other entry routes handle writes.
  it.each(['/ja', '/ja/channels', '/en/category', '/en/music', '/zh-Hant/channels'])(
    'leaves POST %s on the entry pass-through, as before /events joined', async (path) => {
      const response = await middleware(request(path, 'POST'));
      expect(response.headers.get('x-middleware-next')).toBe('1');
      expect(response.headers.get('set-cookie')).toBeNull();
      expect(updateSession).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['/ja?branch=en', '', '/ja/feed?branch=en'],
    ['/zh-Hant', 'ts-branch=JP', '/zh-Hant/feed?branch=jp'],
  ])('keeps the home filtering rewrite for POST %s', async (path, cookie, target) => {
    const response = await middleware(request(path, 'POST', cookie));
    expect(response.headers.get('x-middleware-rewrite')).toBe(`https://example.test${target}`);
    expect(updateSession).not.toHaveBeenCalled();
  });

  it.each([
    ['/ja?branch=en', '', '/ja/feed?branch=en'],
    ['/en?game=Apex', '', '/en/feed?game=Apex'],
    ['/zh-Hant', 'ts-branch=JP', '/zh-Hant/feed?branch=jp'],
  ])('preserves home filtering on %s', async (path, cookie, target) => {
    const response = await middleware(request(path, 'GET', cookie));
    expect(response.headers.get('x-middleware-rewrite')).toBe(`https://example.test${target}`);
    expect(response.headers.get('set-cookie')).toBeNull();
  });

  it.each(['/en/settings', '/ja/music/artist/test', '/en/channels/chat', '/english', '/ja/watch/youtube/video'])(
    'does not expand the new middleware exception to %s', async (path) => {
      await middleware(request(path));
      expect(updateSession).toHaveBeenCalledTimes(1);
    },
  );
});

describe('published language channel profiles', () => {
  // A crawler's or search visitor's first request to /ja/channel/<slug> must
  // not be stamped with the *negotiated* locale (zh-Hant for no
  // Accept-Language), or the next unprefixed page flips to Chinese, and a
  // Set-Cookie keeps the page out of the response cache.
  it.each(['GET', 'HEAD'])('keeps %s localized channel profiles free of Set-Cookie and Auth', async (method) => {
    for (const locale of ['zh-Hant', 'ja', 'en']) {
      for (const cookie of ['', 'ts-locale=zh-Hans; sb-test-auth-token.0=session']) {
        const response = await middleware(request(`/${locale}/channel/kaga-sumire`, method, cookie));
        expect(response.headers.get('x-middleware-next')).toBe('1');
        expect(response.headers.get('x-middleware-rewrite')).toBeNull();
        expect(response.headers.get('set-cookie')).toBeNull();
        expect(updateSession).not.toHaveBeenCalled();
      }
    }
  });

  it.each([
    ['POST', '/ja/channel/kaga-sumire'],
    ['GET', '/zh-Hans/channel/kaga-sumire'],
    ['GET', '/ja/channel/kaga-sumire/playlists'],
    ['GET', '/ja/channel/kaga-sumire/'],
    ['GET', '/ja/channel'],
  ])('leaves neighbouring %s %s on the existing Auth path', async (method, path) => {
    await middleware(request(path, method));
    expect(updateSession).toHaveBeenCalledTimes(1);
  });

  it('still negotiates and stamps the unprefixed profile on a first visit', async () => {
    const response = await middleware(request('/channel/kaga-sumire'));
    expect(response.headers.get('x-middleware-rewrite')).toBe('https://example.test/zh-Hant/channel/kaga-sumire');
    expect(response.headers.get('set-cookie')).toContain('ts-locale=zh-Hant');
  });
});

describe('legacy stream-browse URLs', () => {
  // `/filter/*`, `/category?game=` and `/channel/<slug>/archive` folded into
  // `/streams`; the pure mapping is covered in lib/public-paths.test.ts. This
  // pins where the 308 sits: before Auth, before the locale rewrite, and with
  // a published `/<locale>/` prefix kept (`/en/filter/upcoming` was a sitemap
  // entry and must not 404).
  it.each([
    ['/filter/upcoming?cursor=abc', '/streams/upcoming?cursor=abc'],
    ['/filter/recent?branch=jp', '/streams?range=3d&branch=jp'],
    ['/category?game=apex', '/streams?game=apex'],
    ['/channel/kaga-sumire/archive?page=2', '/streams?member=kaga-sumire'],
    ['/en/filter/upcoming', '/en/streams/upcoming'],
    ['/zh-Hant/filter/live?platform=twitch', '/zh-Hant/streams/live?platform=twitch'],
  ])('308s %s to %s before Auth or locale work', async (path, target) => {
    const response = await middleware(request(path));
    expect(response.status).toBe(308);
    expect(response.headers.get('location')).toBe(`https://example.test${target}`);
    expect(response.headers.get('x-middleware-rewrite')).toBeNull();
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(updateSession).not.toHaveBeenCalled();
  });

  it.each(['/streams', '/streams/live?game=apex', '/en/streams/upcoming', '/category', '/channel/kaga-sumire'])(
    'does not redirect %s', async (path) => {
      const response = await middleware(request(path));
      expect(response.status).not.toBe(308);
      expect(response.headers.get('location')).toBeNull();
    },
  );
});


describe('release-note updates without cookies or Auth', () => {
  // Shared-cacheable only without Set-Cookie (cloudflare/response-cache.mjs).
  it.each(['GET', 'HEAD'])('keeps %s explicit-locale /updates free of Set-Cookie and Auth', async (method) => {
    for (const locale of ['zh-Hant', 'zh-Hans', 'en', 'ja']) {
      for (const cookie of ['', 'ts-locale=en; sb-test-auth-token.0=session']) {
        const response = await middleware(request(`/${locale}/updates`, method, cookie));
        expect(response.headers.get('x-middleware-next')).toBe('1');
        expect(response.headers.get('set-cookie')).toBeNull();
        expect(updateSession).not.toHaveBeenCalled();
      }
    }
  });

  it.each(['', 'sb-test-auth-token.0=session'])('serves GET /api/updates/latest without Set-Cookie or Auth (cookie=%s)', async (cookie) => {
    const response = await middleware(request('/api/updates/latest', 'GET', cookie));
    expect(response.headers.get('x-middleware-next')).toBe('1');
    expect(response.cookies.getAll()).toEqual([]);
    expect(updateSession).not.toHaveBeenCalled();
  });

  it.each([
    ['GET', '/ja/updates-x'],
    ['GET', '/ja/updates/x'],
    ['POST', '/ja/updates'],
    ['GET', '/api/updates/other'],
    ['GET', '/api/updates/latest/x'],
    ['POST', '/api/updates/latest'],
    ['HEAD', '/api/updates/latest'],
  ])('leaves neighbouring %s %s on the existing Auth path', async (method, path) => {
    await middleware(request(path, method));
    expect(updateSession).toHaveBeenCalledTimes(1);
  });

  it('still rewrites plain /updates to the visitor’s locale', async () => {
    const response = await middleware(request('/updates', 'GET', 'ts-locale=ja'));
    expect(response.headers.get('x-middleware-rewrite')).toBe('https://example.test/ja/updates');
    expect(updateSession).not.toHaveBeenCalled();
  });
});

describe('news & events without cookies or Auth', () => {
  // Shared-cacheable only without Set-Cookie (cloudflare/response-cache.mjs).
  it.each(['GET', 'HEAD'])('keeps %s explicit-locale /events free of Set-Cookie and Auth', async (method) => {
    for (const locale of ['zh-Hant', 'zh-Hans', 'en', 'ja']) {
      for (const cookie of ['', 'ts-locale=en; sb-test-auth-token.0=session']) {
        const response = await middleware(request(`/${locale}/events`, method, cookie));
        expect(response.headers.get('x-middleware-next')).toBe('1');
        expect(response.headers.get('set-cookie')).toBeNull();
        expect(updateSession).not.toHaveBeenCalled();
      }
    }
  });

  it.each([['GET', '/ja/events-x'], ['POST', '/ja/events'], ['GET', '/ja/events/other']])(
    'leaves neighbouring %s %s on the existing Auth path',
    async (method, path) => {
      await middleware(request(path, method));
      expect(updateSession).toHaveBeenCalledTimes(1);
    },
  );

  it('still rewrites plain /events to the visitor’s locale', async () => {
    const response = await middleware(request('/events', 'GET', 'ts-locale=ja'));
    expect(response.headers.get('x-middleware-rewrite')).toBe('https://example.test/ja/events');
    expect(updateSession).not.toHaveBeenCalled();
  });
});

describe('external live snapshot reads without cookies or Auth', () => {
  const path = '/api/external-live/042d28ac-9bcc-4b23-a4ee-e0ad533109b9/youtube';
  it.each(['', 'sb-test-auth-token.0=session'])('serves GET snapshots without Set-Cookie or Auth (cookie=%s)', async (cookie) => {
    const response = await middleware(request(path, 'GET', cookie));
    expect(response.headers.get('x-middleware-next')).toBe('1');
    expect(response.cookies.getAll()).toEqual([]);
    expect(updateSession).not.toHaveBeenCalled();
  });

  it.each([
    ['POST', path],
    ['GET', '/api/external-live/not-a-uuid/youtube'],
    ['GET', `${path}/x`],
    ['GET', '/api/external-live/042d28ac-9bcc-4b23-a4ee-e0ad533109b9/niconico'],
  ])('leaves %s %s on the existing Auth path', async (method, target) => {
    await middleware(request(target, method));
    expect(updateSession).toHaveBeenCalledTimes(1);
  });
});

describe('retired CR Cup campaign routes redirect cleanly without cookies or Auth', () => {
  it.each(['GET', 'HEAD'])('308-redirects %s bare and explicit-locale CR Cup routes to /events and drops obsolete query params', async (method) => {
    for (const [prefix, target] of [
      ['', 'https://example.test/events'],
      ['/zh-Hant', 'https://example.test/zh-Hant/events'],
      ['/zh-Hans', 'https://example.test/zh-Hans/events'],
      ['/en', 'https://example.test/en/events'],
      ['/ja', 'https://example.test/ja/events'],
    ] as const) {
      for (const path of ['/events/cr-cup-apex-11', '/events/cr-cup-apex-11/', '/events/cr-cup-apex-11/watch', '/events/cr-cup-apex-11/watch?team=8']) {
        for (const cookie of ['', 'ts-locale=ja; sb-test-auth-token.0=session']) {
          const response = await middleware(request(`${prefix}${path}`, method, cookie));
          expect(response.status, `${method} ${prefix}${path}`).toBe(308);
          expect(response.headers.get('location'), `${method} ${prefix}${path}`).toBe(target);
          expect(response.headers.get('set-cookie')).toBeNull();
          expect(updateSession).not.toHaveBeenCalled();
        }
      }
    }
  });

  it.each([
    ['GET', '/en/events/cr-cup-apex-11/x'],
    ['GET', '/en/events/other'],
    // Bare /en/events is the session-free news page (see 'news & events without cookies or Auth').
    ['POST', '/en/events/cr-cup-apex-11'],
    ['GET', '/fr/events/cr-cup-apex-11'],
    ['GET', '/api/campaigns/cr-cup-apex-11/state'],
    ['POST', '/api/campaigns/cr-cup-apex-11/state'],
    ['HEAD', '/api/campaigns/cr-cup-apex-11/state'],
    ['GET', '/api/campaigns/cr-cup-apex-11/state/x'],
    ['GET', '/api/campaigns/other/state'],
  ])('leaves neighbouring or retired API %s %s on the normal Auth path', async (method, path) => {
    await middleware(request(path, method));
    expect(updateSession).toHaveBeenCalledTimes(1);
  });
});

describe('explicit streams locale navigation', () => {
  it.each(['en', 'ja', 'zh-Hant', 'zh-Hans'])('keeps %s across all tabs without Auth or cookie negotiation', async (locale) => {
    for (const suffix of ['', '/live', '/upcoming?page=2']) {
      const response = await middleware(request(`/${locale}/streams${suffix}`, 'GET', 'ts-locale=en; sb-test-auth-token.0=session'));
      expect(response.headers.get('x-middleware-next')).toBe('1');
      expect(response.headers.get('set-cookie')).toBeNull();
      expect(updateSession).not.toHaveBeenCalled();
    }
  });
  it('redirects the Past alias before locale rewriting or Auth', async () => {
    const response = await middleware(request('/zh-Hans/streams/past?game=apex'));
    expect(response.status).toBe(308);
    expect(response.headers.get('location')).toBe('https://example.test/zh-Hans/streams?game=apex');
    expect(updateSession).not.toHaveBeenCalled();
  });
});

// Exercise the installed Next matcher as well as middleware: the recent CDN
// exception sees the LAST range, unlike the page's FIRST-value parser.
describe('repeated Past ranges cannot render under the wrong CDN rule', () => {
  it.each(['', '/en', '/ja', '/zh-Hant', '/zh-Hans'])('canonicalizes %s ranges once before Auth/rendering', async (prefix) => {
    for (const [query, first, cached] of [
      ['range=7d&range=3d', '7d', false],
      ['range=3d&range=7d', '3d', true],
      ['range=3d&range=3d', '3d', true],
      ['range=&range=3d', '', true],
    ] as const) {
      for (const method of ['GET', 'HEAD']) {
        const response = await middleware(request(`${prefix}/streams?${query}&utm_source=test`, method));
        expect(response.status).toBe(308);
        expect(response.headers.get('set-cookie')).toBeNull();
        expect(response.headers.get('x-middleware-rewrite')).toBeNull();
        const target = new URL(response.headers.get('location')!);
        expect(target.pathname).toBe(`${prefix}/streams`);
        expect(target.searchParams.getAll('range')).toEqual([first]);
        expect(target.searchParams.get('utm_source')).toBe('test');
        const next = await middleware(request(target.pathname + target.search, method));
        expect(next.headers.get('location')).toBeNull();
        const headers = await unstable_getResponseFromNextConfig({
          url: target.href, nextConfig: { headers: async () => buildTempUncacheCdnHeaders() as Header[] },
        });
        expect(headers.headers.get('Vercel-CDN-Cache-Control')).toBe(cached ? TEMP_UNCACHE_CDN_CACHE_CONTROL : null);
      }
    }
    expect(updateSession).not.toHaveBeenCalled();
  });
});

// The Worker cache renders a cookie-less first visit as if it carried the
// negotiated `ts-locale`, then stamps that cookie itself. That is only sound
// while middleware, left alone, would rewrite onto the same locale and stamp
// the same cookie. Run the real middleware behind the real cache wrapper.
describe('Cloudflare first-visit cache matches middleware negotiation', () => {
  const withoutExpires = (cookie: string | null) => cookie?.replace(/; Expires=[^;]+/, '') ?? null;
  // Every negotiated (unprefixed) cache family, so a new rule cannot skip this.
  const negotiatedPaths = TEMP_UNCACHE_CDN_ROUTES
    .filter((rule) => !rule.source.startsWith('/:locale('))
    .map((rule) => rule.source.replace(/:[a-z]+/gi, 'fixture')
      + (rule.hasQuery?.length ? `?${rule.hasQuery.map(({ key, value }) => `${key}=${value}`).join('&')}` : ''));

  it('covers every negotiated cache family', () => {
    expect(negotiatedPaths).toEqual(expect.arrayContaining(['/', '/channels', '/streams?range=3d', '/songs/fixture']));
    expect(negotiatedPaths).toHaveLength(new Set(negotiatedPaths).size);
  });

  it.each([undefined, '', 'en-US,en;q=0.9', 'ja', 'zh-CN', 'zh-TW', 'ko, vi', '*', 'en;q=0.1, ja;q=0.9'])(
    'Accept-Language %j', async (acceptLanguage) => {
      const headers: Record<string, string> = acceptLanguage === undefined ? {} : { 'accept-language': acceptLanguage };
      for (const path of negotiatedPaths) {
        const direct = await middleware(new NextRequest(`https://example.test${path}`, { headers }));
        const origin = vi.fn(async (req: Request) => {
          const routed = await middleware(new NextRequest(req));
          const setCookie = routed.headers.get('set-cookie');
          return new Response(routed.headers.get('x-middleware-rewrite'), { headers: {
            'content-type': 'text/html; charset=utf-8',
            'vercel-cdn-cache-control': 'public, s-maxage=60',
            ...(setCookie ? { 'set-cookie': setCookie } : {}),
          } });
        });
        const cache = { match: vi.fn(async () => undefined), put: vi.fn(async () => {}) };
        // The cache copy is stored after its body ends, inside waitUntil.
        const pending: Promise<unknown>[] = [];
        const response = await cachedPublicResponse(
          new Request(`https://example.test${path}`, { headers }),
          { CF_RESPONSE_CACHE_ENABLED: '1', CF_VERSION_METADATA: { id: 'fixture' } },
          { waitUntil: (promise: Promise<unknown>) => { pending.push(promise); } }, origin, cache,
        );
        expect(await response.text()).toBe(direct.headers.get('x-middleware-rewrite'));
        await Promise.all(pending);
        expect(direct.headers.get('set-cookie')).toMatch(/^ts-locale=/);
        expect(withoutExpires(response.headers.get('set-cookie'))).toBe(withoutExpires(direct.headers.get('set-cookie')));
        // The rendered representation carries no Set-Cookie, so it is stored.
        expect(cache.put).toHaveBeenCalledOnce();
        expect(response.headers.get('x-vspodex-response-cache')).toBe('MISS');
      }
      expect(updateSession).not.toHaveBeenCalled();
    },
  );
});

describe('search APIs and the category index without cookies or Auth', () => {
  // A Set-Cookie (locale stamp or session refresh) keeps the category index out
  // of cloudflare/response-cache.mjs; the search APIs read no session either.
  const paths = ['/api/search?q=apex', '/api/command-palette/search?q=apex', '/api/command-palette/search?q=', '/api/categories/index'];
  it.each(paths.flatMap((path) => ['', 'ts-locale=ja', 'sb-test-auth-token.0=session', 'ts-locale=en; sb-test-auth-token.0=session']
    .map((cookie) => [path, cookie])))('passes GET %s through with no Set-Cookie (cookie=%s)', async (path, cookie) => {
    const response = await middleware(request(path, 'GET', cookie));
    expect(response.headers.get('x-middleware-next')).toBe('1');
    expect(response.cookies.getAll()).toEqual([]);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(updateSession).not.toHaveBeenCalled();
  });

  it.each([
    ['POST', '/api/search'],
    ['HEAD', '/api/categories/index'],
    ['GET', '/api/search/other'],
    ['GET', '/api/categories/index/x'],
    ['GET', '/api/command-palette/other'],
  ])('leaves neighbouring %s %s on the existing Auth path', async (method, path) => {
    await middleware(request(path, method));
    expect(updateSession).toHaveBeenCalledTimes(1);
  });
});

// Failure mode: public read routes omitted from middleware GET bypass receive
// Set-Cookie: ts-locale (causing response-cache.mjs BYPASS) and pay Supabase
// updateSession() for signed-in visitors.
describe('newly cached public read APIs, RSS, and iCalendar bypass without Set-Cookie or Auth', () => {
  const uuid = '042d28ac-9bcc-4b23-a4ee-e0ad533109b9';
  const rev = '0123456789abcdef0123456789abcdef';
  const jsonPaths = [
    '/api/subtitles/queue',
    '/api/subtitles/queue?v=2',
    '/api/streams/live',
    '/api/streams/live-guests',
    '/api/channels/index',
    '/api/songs/index',
    `/api/streams/${uuid}/collaborators`,
    `/api/streams/${uuid}/collaborators?revision=${rev}`,
  ];

  it.each(jsonPaths.flatMap((path) => ['', 'ts-locale=ja', 'sb-test-auth-token.0=session']
    .map((cookie) => [path, cookie])))('passes GET %s without Set-Cookie or Auth (cookie=%s)', async (path, cookie) => {
    const response = await middleware(request(path, 'GET', cookie));
    expect(response.headers.get('x-middleware-next')).toBe('1');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.cookies.getAll()).toEqual([]);
    expect(updateSession).not.toHaveBeenCalled();
  });

  it.each(['GET', 'HEAD'])('passes %s /feed.xml without Set-Cookie or Auth', async (method) => {
    for (const cookie of ['', 'ts-locale=ja', 'sb-test-auth-token.0=session']) {
      const response = await middleware(request('/feed.xml', method, cookie));
      expect(response.headers.get('x-middleware-next')).toBe('1');
      expect(response.headers.get('set-cookie')).toBeNull();
      expect(updateSession).not.toHaveBeenCalled();
    }
  });

  it.each(['GET', 'HEAD'])('rewrites unprefixed %s /channel/[slug]/schedule.ics and passes localized variants without Set-Cookie or Auth', async (method) => {
    for (const cookie of ['', 'ts-locale=ja', 'sb-test-auth-token.0=session']) {
      const unprefixed = await middleware(request('/channel/kaga-sumire/schedule.ics', method, cookie));
      expect(unprefixed.headers.get('x-middleware-rewrite')).toBe('https://example.test/zh-Hant/channel/kaga-sumire/schedule.ics');
      expect(unprefixed.headers.get('set-cookie')).toBeNull();
      expect(unprefixed.cookies.getAll()).toEqual([]);
      for (const locale of ['zh-Hant', 'zh-Hans', 'ja', 'en']) {
        const localized = await middleware(request(`/${locale}/channel/kaga-sumire/schedule.ics`, method, cookie));
        expect(localized.headers.get('x-middleware-next')).toBe('1');
        expect(localized.headers.get('x-middleware-rewrite')).toBeNull();
        expect(localized.headers.get('set-cookie')).toBeNull();
      }
    }
    expect(updateSession).not.toHaveBeenCalled();
  });

  it.each([
    ['POST', '/api/subtitles/queue'],
    ['HEAD', '/api/subtitles/queue'],
    ['GET', '/api/subtitles/queue/extra'],
    ['POST', '/api/streams/live'],
    ['GET', '/api/streams/live/extra'],
    ['POST', '/api/streams/live-guests'],
    ['POST', '/api/channels/index'],
    ['GET', '/api/channels/index/extra'],
    ['POST', '/api/songs/index'],
    ['GET', '/api/songs/index/extra'],
    ['POST', `/api/streams/${uuid}/collaborators`],
    ['HEAD', `/api/streams/${uuid}/collaborators`],
    ['GET', '/api/streams/not-a-uuid/collaborators'],
    ['GET', `/api/streams/${uuid}/collaborators/extra`],
    ['POST', '/feed.xml'],
    ['GET', '/feed.xml/extra'],
    ['POST', '/ja/channel/kaga-sumire/schedule.ics'],
    ['GET', '/fr/channel/kaga-sumire/schedule.ics'],
    ['GET', '/ja/channel/kaga-sumire/schedule.ics/extra'],
    ['GET', '/api/me'],
    ['POST', '/api/watch-progress'],
    ['GET', '/favorites'],
    ['GET', '/settings'],
  ])('retains Auth handling for neighbouring or personalized %s %s', async (method, path) => {
    await middleware(request(path, method));
    expect(updateSession).toHaveBeenCalledTimes(1);
  });
});
