import { describe, expect, it } from 'vitest';
import { filteredTwinFor, isLocalizedEventsPath, isLocalizedUpdatesPath, isPublicPath, legacyStreamsRedirect, retiredCampaignRedirect } from './public-paths';

describe('isPublicPath', () => {
  it('matches the public routes and their children', () => {
    for (const p of [
      '/',
      '/watch/youtube/abc123',
      '/channel/kaga-sumire',
      '/channel/kaga-sumire/schedule.ics',
      '/channels',
      '/feed',
      '/clips',
      '/clips/channel/UCabc',
      '/category',
      '/streams',
      '/streams/live',
      '/streams/upcoming',
      '/music/artist/x',
      '/songs/123',
      '/search',
      '/privacy',
      '/terms',
      '/updates',
      '/events/cr-cup-apex-11',
      '/events/cr-cup-apex-11/watch',
    ]) {
      expect(isPublicPath(p), p).toBe(true);
    }
  });

  it('leaves root-level route handlers and account routes alone', () => {
    for (const p of [
      '/feed.xml',
      '/schedule.ics',
      '/sitemap.xml',
      '/robots.txt',
      '/favorites',
      '/notes',
      '/login',
      '/settings',
      '/admin/channels',
      '/api/streams/live',
      '/channelsx',
      '/streamsx',
      '/musical',
      '/searching',
      '/updates-secret',
    ]) {
      expect(isPublicPath(p), p).toBe(false);
    }
  });
});

describe('filteredTwinFor', () => {
  it('routes filtered home views onto the dynamic twin', () => {
    expect(filteredTwinFor('/', new URLSearchParams('branch=jp'))).toBe('/feed');
    expect(filteredTwinFor('/', new URLSearchParams('game=apex'))).toBe('/feed');
  });

  it('never re-rewrites the twins or unfiltered views', () => {
    expect(filteredTwinFor('/', new URLSearchParams(''))).toBeNull();
    expect(filteredTwinFor('/feed', new URLSearchParams('branch=jp'))).toBeNull();
    expect(filteredTwinFor('/channels', new URLSearchParams('branch=jp'))).toBeNull();
  });
});

describe('legacyStreamsRedirect', () => {
  const redirect = (path: string, query = '') =>
    legacyStreamsRedirect(path, new URLSearchParams(query));

  describe('/filter/*', () => {
    it('maps live and upcoming onto their status segment, params intact', () => {
      expect(redirect('/filter/live')).toBe('/streams/live');
      expect(redirect('/filter/upcoming')).toBe('/streams/upcoming');
      expect(redirect('/filter/live', 'branch=jp&game=apex')).toBe(
        '/streams/live?branch=jp&game=apex',
      );
      expect(redirect('/filter/upcoming', 'cursor=abc&platform=twitch')).toBe(
        '/streams/upcoming?cursor=abc&platform=twitch',
      );
    });

    it('maps recent onto the 3-day past window and drops the cursor', () => {
      expect(redirect('/filter/recent')).toBe('/streams?range=3d');
      expect(redirect('/filter/recent', 'branch=en&cursor=xyz&game=valorant')).toBe(
        '/streams?range=3d&branch=en&game=valorant',
      );
    });

    it('overrides any range a recent link already carried', () => {
      expect(redirect('/filter/recent', 'range=1y&branch=jp')).toBe(
        '/streams?range=3d&branch=jp',
      );
      expect(redirect('/filter/recent', 'range=7d&range=1m')).toBe('/streams?range=3d');
    });

    it('tolerates a trailing slash', () => {
      expect(redirect('/filter/live/')).toBe('/streams/live');
    });

    it('ignores unknown filter types', () => {
      expect(redirect('/filter/ended')).toBeNull();
      expect(redirect('/filter/')).toBeNull();
      expect(redirect('/filter/live/extra')).toBeNull();
    });
  });

  describe('/category', () => {
    it('moves a game archive onto /streams, game first', () => {
      expect(redirect('/category', 'game=apex')).toBe('/streams?game=apex');
      // `page` is rescaled from /category's 24 rows to /streams' 36: page 3
      // began at row 49, which /streams shows on page 2.
      expect(redirect('/category', 'game=Fate%2FGrand%20Order&platform=youtube&page=3')).toBe(
        '/streams?game=Fate%2FGrand+Order&platform=youtube&page=2',
      );
      expect(redirect('/category/', 'game=chat')).toBe('/streams?game=chat');
    });

    it('leaves the directory alone when there is no (or an empty) game', () => {
      expect(redirect('/category')).toBeNull();
      expect(redirect('/category', 'branch=jp')).toBeNull();
      expect(redirect('/category', 'game=')).toBeNull();
      expect(redirect('/category', 'game=%20%20')).toBeNull();
    });
  });

  describe('/channel/<slug>/archive', () => {
    it('becomes a member filter on /streams', () => {
      expect(redirect('/channel/kaga-sumire/archive')).toBe('/streams?member=kaga-sumire');
      // Page 2 of the 20-row channel archive began at row 21 — page 1 of 36.
      expect(redirect('/channel/kaga-sumire/archive', 'range=1m&sort=long&page=2')).toBe(
        '/streams?range=1m&sort=long&member=kaga-sumire',
      );
      // Page 9 began at row 161 → page 5 of 36 (rows 145–180).
      expect(redirect('/channel/kaga-sumire/archive', 'page=9')).toBe(
        '/streams?member=kaga-sumire&page=5',
      );
      expect(redirect('/channel/kaga-sumire/archive/')).toBe('/streams?member=kaga-sumire');
    });

    it('merges into an existing member list without duplicates', () => {
      expect(redirect('/channel/kaga-sumire/archive', 'member=hinano-tachibana')).toBe(
        '/streams?member=kaga-sumire',
      );
      expect(redirect('/channel/kaga-sumire/archive', 'member=kaga-sumire')).toBe(
        '/streams?member=kaga-sumire',
      );
      expect(
        redirect('/channel/kaga-sumire/archive', 'member=a%2Ckaga-sumire%2C%20b%20&member=zzz'),
      ).toBe('/streams?member=kaga-sumire');
    });

    it('does not redirect a slug that is not a channel slug', () => {
      expect(redirect('/channel/Kaga_Sumire/archive')).toBeNull();
      expect(redirect('/channel/%E3%81%82/archive')).toBeNull();
      expect(redirect(`/channel/${'a'.repeat(65)}/archive`)).toBeNull();
    });

    it('leaves the other channel sub-routes alone', () => {
      expect(redirect('/channel/kaga-sumire')).toBeNull();
      expect(redirect('/channel/kaga-sumire/playlists')).toBeNull();
      expect(redirect('/channel/kaga-sumire/archive/2024')).toBeNull();
    });
  });

  describe('published language prefixes', () => {
    it('keeps the language of a /<locale>/ legacy URL', () => {
      // `/en/filter/upcoming` was a published sitemap entry: it must land on
      // the published `/en/streams/upcoming`, not 404 or lose its language.
      expect(redirect('/en/filter/upcoming')).toBe('/en/streams/upcoming');
      expect(redirect('/zh-Hant/filter/upcoming', 'cursor=abc&platform=twitch')).toBe(
        '/zh-Hant/streams/upcoming?cursor=abc&platform=twitch',
      );
      expect(redirect('/ja/filter/recent', 'branch=jp&cursor=x')).toBe(
        '/ja/streams?range=3d&branch=jp',
      );
      expect(redirect('/ja/category', 'game=apex')).toBe('/ja/streams?game=apex');
      expect(redirect('/en/channel/kaga-sumire/archive', 'page=9')).toBe(
        '/en/streams?member=kaga-sumire&page=5',
      );
      expect(redirect('/en/filter/live/')).toBe('/en/streams/live');
    });

    it('knows all supported locales as a whole segment, once', () => {
      expect(redirect('/zh-Hans/filter/live')).toBe('/zh-Hans/streams/live');
      expect(redirect('/english/filter/live')).toBeNull();
      expect(redirect('/en')).toBeNull();
      expect(redirect('/en/')).toBeNull();
      expect(redirect('/en/category')).toBeNull();
      expect(redirect('/en/streams/live')).toBeNull();
      expect(redirect('/en/ja/filter/live')).toBeNull();
    });
  });

  it('returns null for unrelated paths, including the new ones', () => {
    for (const p of [
      '/',
      '/feed',
      '/streams',
      '/streams/live',
      '/streams/upcoming',
      '/channels',
      '/watch/youtube/abc',
      '/favorites',
      '/filters/live',
      '/categoryx',
      '/en/streams',
      '/ja/filters/live',
    ]) {
      expect(redirect(p, 'game=apex'), p).toBeNull();
    }
  });

  it('never emits an absolute URL or a foreign host', () => {
    for (const target of [
      redirect('/filter/live', 'game=%2F%2Fevil.example'),
      redirect('/category', 'game=https%3A%2F%2Fevil.example'),
      redirect('/channel/kaga-sumire/archive', 'member=%2F%2Fevil.example'),
    ]) {
      expect(target).not.toBeNull();
      expect(target!.startsWith('/streams')).toBe(true);
      expect(target!.startsWith('//')).toBe(false);
    }
  });
});


describe('legacy browse identity and canonical aliases', () => {
  it('does not let previously ignored archive facets override the recent window', () => {
    expect(legacyStreamsRedirect('/filter/recent', new URLSearchParams(
      'year=2020&from=2020-01-01&to=2020-01-02&flag=clip&dur=long&sort=old&page=9&member=other&game=apex',
    ))).toBe('/streams?range=3d&game=apex');
  });
  it('cannot lose the path member to the input member cap or contradict it with a branch', () => {
    const search = new URLSearchParams({ member: Array.from({ length: 45 }, (_, n) => `other-${n}`).join(','), branch: 'en', game: 'apex' });
    expect(legacyStreamsRedirect('/channel/kaga-sumire/archive', search)).toBe('/streams?member=kaga-sumire');
    expect(search.get('branch')).toBe('en');
  });
  it.each(['', '/en', '/ja', '/zh-Hant', '/zh-Hans'])('canonicalizes the %s Past alias without losing facets', (prefix) => {
    expect(legacyStreamsRedirect(`${prefix}/streams/past`, new URLSearchParams('game=apex&page=2')))
      .toBe(`${prefix}/streams?game=apex&page=2`);
  });
});


it.each(['live', 'upcoming'])('does not activate formerly ignored member/page parameters on legacy %s', (status) => {
  expect(legacyStreamsRedirect(`/filter/${status}`, new URLSearchParams('member=other&page=9&game=apex')))
    .toBe(`/streams/${status}?game=apex`);
});

describe('isLocalizedEventsPath', () => {
  it('matches only the four explicit-locale /events pages', () => {
    for (const p of ['/zh-Hant/events', '/zh-Hans/events', '/ja/events', '/en/events']) {
      expect(isLocalizedEventsPath(p), p).toBe(true);
    }
    for (const p of ['/events', '/ja/events/', '/ja/events-x', '/ja/events/cr-cup-apex-11', '/fr/events', '/JA/events', '/api/news/mcp']) {
      expect(isLocalizedEventsPath(p), p).toBe(false);
    }
  });
});

describe('isLocalizedUpdatesPath', () => {
  it('matches only the exact explicit-locale release-notes page', () => {
    for (const p of ['/zh-Hant/updates', '/zh-Hans/updates', '/ja/updates', '/en/updates']) {
      expect(isLocalizedUpdatesPath(p), p).toBe(true);
    }
    for (const p of ['/updates', '/ja/updates/', '/ja/updates-x', '/ja/updates/x', '/fr/updates', '/JA/updates', '/api/updates/latest']) {
      expect(isLocalizedUpdatesPath(p), p).toBe(false);
    }
  });
});

describe('retiredCampaignRedirect', () => {
  it('redirects retired CR Cup hub and POV paths to /events while preserving explicit locale prefixes', () => {
    expect(retiredCampaignRedirect('/events/cr-cup-apex-11')).toBe('/events');
    expect(retiredCampaignRedirect('/events/cr-cup-apex-11/')).toBe('/events');
    expect(retiredCampaignRedirect('/events/cr-cup-apex-11/watch')).toBe('/events');
    expect(retiredCampaignRedirect('/events/cr-cup-apex-11/watch/')).toBe('/events');
    for (const locale of ['zh-Hant', 'zh-Hans', 'ja', 'en']) {
      expect(retiredCampaignRedirect(`/${locale}/events/cr-cup-apex-11`)).toBe(`/${locale}/events`);
      expect(retiredCampaignRedirect(`/${locale}/events/cr-cup-apex-11/`)).toBe(`/${locale}/events`);
      expect(retiredCampaignRedirect(`/${locale}/events/cr-cup-apex-11/watch`)).toBe(`/${locale}/events`);
      expect(retiredCampaignRedirect(`/${locale}/events/cr-cup-apex-11/watch/`)).toBe(`/${locale}/events`);
    }
    for (const p of [
      '/en/events/cr-cup-apex-11/x', '/events/cr-cup-apex-11/x', '/en/events/cr-cup-apex-12',
      '/en/events', '/events', '/fr/events/cr-cup-apex-11', '/api/campaigns/cr-cup-apex-11/state',
    ]) {
      expect(retiredCampaignRedirect(p), p).toBeNull();
    }
  });
});
