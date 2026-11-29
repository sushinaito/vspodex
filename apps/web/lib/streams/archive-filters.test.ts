import { describe, expect, it } from 'vitest';
import {
  EMPTY_ARCHIVE_FILTERS,
  archiveTokenLabel,
  buildArchiveHref,
  clearArchiveFilters,
  forStreamsStatus,
  hasArchiveFilters,
  listArchiveTokens,
  parseArchiveFilters,
  parseStreamsStatus,
  streamsBasePath,
  streamsFacetSpec,
  toggleArchiveValue,
  withArchiveFilter,
  ARCHIVE_DURATIONS,
  HISTORY_FACETS,
  PLAYLIST_FACETS,
  MAX_ARCHIVE_MEMBERS,
  MAX_ARCHIVE_PAGE,
  STREAMS_LIVE_FACETS,
  STREAMS_PAST_FACETS,
  STREAMS_STATUSES,
  STREAMS_UPCOMING_FACETS,
  type ArchiveFilterState,
  type ArchiveGameOption,
} from './archive-filters';

const GAME = { game: '雑談' };

describe('parseArchiveFilters', () => {
  it('defaults to an unfiltered, newest-first first page', () => {
    expect(parseArchiveFilters({})).toEqual(EMPTY_ARCHIVE_FILTERS);
  });

  it('keeps the legacy range tokens the old chips emitted', () => {
    // `/category?range=3m` links are already out in the wild — bookmarks,
    // shared URLs, the pre-bar chip row. They have to keep resolving.
    expect(parseArchiveFilters({ range: '3m' }).range).toBe('3m');
    expect(parseArchiveFilters({ range: '1y' }).range).toBe('1y');
  });

  it('drops values it does not recognise instead of throwing', () => {
    // These URLs get hand-edited and outlive builds; `sort=peak` was a real
    // option in an earlier draft of the bar.
    const s = parseArchiveFilters({
      range: 'forever',
      sort: 'peak',
      platform: 'kick',
      branch: 'de',
      year: '20260',
      page: '-3',
    });
    expect(s.range).toBeNull();
    expect(s.sort).toBe('new');
    expect(s.platform).toBeNull();
    expect(s.branch).toBeNull();
    expect(s.year).toBeNull();
    expect(s.page).toBe(1);
  });

  it('caps the page number so an absurd ?page= cannot overflow the OFFSET bind', () => {
    // postgres.js serialises numbers with String(): 3e17 pages × 36 rows is
    // past bigint, and 22 digits would arrive as `3.6e+22`. Both fail the
    // statement — after a round-trip. Cap in the parser instead.
    expect(parseArchiveFilters({ page: '300000000000000000' }).page).toBe(MAX_ARCHIVE_PAGE);
    expect(parseArchiveFilters({ page: '9999999999999999999999' }).page).toBe(MAX_ARCHIVE_PAGE);
    expect(parseArchiveFilters({ page: '10000' }).page).toBe(10_000);
    expect(parseArchiveFilters({ page: '866' }).page).toBe(866);
  });

  it('strips control bytes from the free-text game value', () => {
    // A NUL in a text bind fails the whole statement in Postgres, and
    // `'\u0000'.trim()` is not empty — so it has to be stripped, not trimmed.
    expect(parseArchiveFilters({ game: '\u0000' }, STREAMS_PAST_FACETS).game).toBeNull();
    expect(parseArchiveFilters({ game: ' \u0000\u001f ' }, STREAMS_PAST_FACETS).game).toBeNull();
    expect(parseArchiveFilters({ game: 'ape\u0000x' }, STREAMS_PAST_FACETS).game).toBe('apex');
    expect(parseArchiveFilters({ game: '\u007fApex Legends' }, STREAMS_PAST_FACETS).game).toBe(
      'Apex Legends',
    );
  });

  it('normalises platform and branch casing', () => {
    expect(parseArchiveFilters({ platform: 'YouTube' }).platform).toBe('youtube');
    expect(parseArchiveFilters({ branch: 'jp' }).branch).toBe('JP');
  });

  it('rejects slugs that are not slug-shaped', () => {
    const s = parseArchiveFilters({ member: 'kaga-sumire,DROP TABLE,../etc,asumi-sena' });
    expect(s.members).toEqual(['kaga-sumire', 'asumi-sena']);
  });

  it('de-duplicates members', () => {
    expect(parseArchiveFilters({ member: 'a,a,b' }).members).toEqual(['a', 'b']);
  });

  it('orders set params canonically, whatever order the URL used', () => {
    const a = parseArchiveFilters({ dur: 'long,short' });
    const b = parseArchiveFilters({ dur: 'short,long' });
    expect(a.durations).toEqual(b.durations);
    expect(a.durations).toEqual(['short', 'long']);
  });

  describe('time precedence', () => {
    it('lets a custom range win over a year and a rolling window', () => {
      const s = parseArchiveFilters({ from: '2024-01-01', to: '2024-12-31', year: '2025', range: '3m' });
      expect(s.from).toBe('2024-01-01');
      expect(s.to).toBe('2024-12-31');
      expect(s.year).toBeNull();
      expect(s.range).toBeNull();
    });

    it('lets a year win over a rolling window', () => {
      const s = parseArchiveFilters({ year: '2025', range: '3m' });
      expect(s.year).toBe(2025);
      expect(s.range).toBeNull();
    });

    it('ignores a half-open custom range', () => {
      const s = parseArchiveFilters({ from: '2024-01-01', range: '3m' });
      expect(s.from).toBeNull();
      expect(s.range).toBe('3m');
    });

    it('ignores a backwards custom range', () => {
      const s = parseArchiveFilters({ from: '2024-12-31', to: '2024-01-01' });
      expect(s.from).toBeNull();
      expect(s.to).toBeNull();
    });

    it('rejects a date that passes the shape test but is not a real day', () => {
      expect(parseArchiveFilters({ from: '2026-02-31', to: '2026-03-05' }).from).toBeNull();
    });

    it('accepts a single-day custom range', () => {
      const s = parseArchiveFilters({ from: '2026-08-21', to: '2026-08-21' });
      expect(s.from).toBe('2026-08-21');
      expect(s.to).toBe('2026-08-21');
    });
  });
});

describe('buildArchiveHref', () => {
  it('emits a bare path when nothing is filtered', () => {
    expect(buildArchiveHref('/category', EMPTY_ARCHIVE_FILTERS)).toBe('/category');
  });

  it('keeps the page-identifying param at the head of the query', () => {
    const href = buildArchiveHref('/category', { ...EMPTY_ARCHIVE_FILTERS, range: '3m' }, GAME);
    expect(href.indexOf('game=')).toBeLessThan(href.indexOf('range='));
  });

  it('omits defaults so one selection has exactly one URL', () => {
    const href = buildArchiveHref('/category', { ...EMPTY_ARCHIVE_FILTERS, sort: 'new', page: 1 }, GAME);
    expect(href).not.toContain('sort=');
    expect(href).not.toContain('page=');
  });

  it('round-trips every field through parse', () => {
    const state: ArchiveFilterState = {
      range: null,
      year: 2025,
      from: null,
      to: null,
      platform: 'twitch',
      branch: 'EN',
      game: '雑談',
      members: ['asumi-sena', 'kaga-sumire'],
      durations: ['short', 'long'],
      flags: ['sub', 'clip'],
      sort: 'long',
      page: 4,
    };
    const href = buildArchiveHref('/category', state, GAME);
    const params = Object.fromEntries(new URL(href, 'https://x.test').searchParams);
    expect(parseArchiveFilters(params)).toEqual(state);
  });

  it('round-trips a custom range', () => {
    const state = { ...EMPTY_ARCHIVE_FILTERS, game: '雑談', from: '2024-01-01', to: '2024-06-30' };
    const href = buildArchiveHref('/category', state, GAME);
    const params = Object.fromEntries(new URL(href, 'https://x.test').searchParams);
    expect(parseArchiveFilters(params)).toEqual(state);
  });
});

describe('withArchiveFilter', () => {
  it('resets to page 1 on any change', () => {
    // Narrowing the filter while staying on page 7 usually lands on a page
    // that no longer exists.
    const s = withArchiveFilter({ ...EMPTY_ARCHIVE_FILTERS, page: 7 }, { platform: 'twitch' });
    expect(s.page).toBe(1);
  });

  it('honours an explicit page — that is what the pager sets', () => {
    expect(withArchiveFilter(EMPTY_ARCHIVE_FILTERS, { page: 3 }).page).toBe(3);
  });
});

describe('toggleArchiveValue', () => {
  it('adds, removes, and keeps the declared order', () => {
    expect(toggleArchiveValue(['long'], 'short', ARCHIVE_DURATIONS)).toEqual(['short', 'long']);
    expect(toggleArchiveValue(['short', 'long'], 'short', ARCHIVE_DURATIONS)).toEqual(['long']);
  });
});

describe('hasArchiveFilters', () => {
  it('ignores sort and page — neither narrows the archive', () => {
    expect(hasArchiveFilters({ ...EMPTY_ARCHIVE_FILTERS, sort: 'long', page: 5 })).toBe(false);
    expect(hasArchiveFilters({ ...EMPTY_ARCHIVE_FILTERS, flags: ['sub'] })).toBe(true);
  });
});

describe('listArchiveTokens', () => {
  it('gives a custom range one token, not two', () => {
    const tokens = listArchiveTokens({ ...EMPTY_ARCHIVE_FILTERS, from: '2024-01-01', to: '2024-06-30' });
    expect(tokens).toHaveLength(1);
    expect(tokens[0]!.kind).toBe('time');
  });

  it('drops exactly one condition per token', () => {
    const state: ArchiveFilterState = {
      ...EMPTY_ARCHIVE_FILTERS,
      range: '3m',
      platform: 'twitch',
      members: ['asumi-sena', 'kaga-sumire'],
      flags: ['sub'],
    };
    const tokens = listArchiveTokens(state);
    expect(tokens).toHaveLength(5);
    for (const token of tokens) {
      expect(listArchiveTokens(token.without)).toHaveLength(tokens.length - 1);
    }
  });

  it('gives each token a distinct id so React keys and SQL aliases hold', () => {
    const tokens = listArchiveTokens({
      ...EMPTY_ARCHIVE_FILTERS,
      members: ['a', 'b'],
      durations: ['short', 'long'],
    });
    expect(new Set(tokens.map((t) => t.id)).size).toBe(tokens.length);
  });

  it('leaves the sort alone when a condition is dropped', () => {
    const tokens = listArchiveTokens({ ...EMPTY_ARCHIVE_FILTERS, sort: 'long', flags: ['sub'] });
    expect(tokens[0]!.without.sort).toBe('long');
  });
});

describe('clearArchiveFilters', () => {
  it('clears every condition but keeps the chosen sort', () => {
    const cleared = clearArchiveFilters({
      ...EMPTY_ARCHIVE_FILTERS,
      range: '3m',
      year: null,
      platform: 'twitch',
      branch: 'JP',
      members: ['a'],
      durations: ['short'],
      flags: ['sub'],
      sort: 'old',
      page: 9,
    });
    expect(hasArchiveFilters(cleared)).toBe(false);
    expect(cleared.sort).toBe('old');
    expect(cleared.page).toBe(1);
  });
});

describe('member cap', () => {
  it('bounds the member list so a crafted URL cannot size the SQL', () => {
    const many = Array.from({ length: 200 }, (_, i) => `member-${i}`).join(',');
    expect(parseArchiveFilters({ member: many }).members).toHaveLength(MAX_ARCHIVE_MEMBERS);
  });
});

describe('facet specs', () => {
  it('drops facets the surface does not declare', () => {
    // A stray ?range= or ?sort= on the live tab must not reach a query that
    // has no control to undo it with.
    const params = {
      member: 'asumi-sena',
      branch: 'jp',
      range: '3m',
      platform: 'twitch',
      sort: 'long',
      dur: 'long',
      flag: 'sub',
    };
    const s = parseArchiveFilters(params, STREAMS_LIVE_FACETS);
    expect(s.range).toBeNull();
    expect(s.sort).toBe('new');
    expect(s.durations).toEqual([]);
    expect(s.flags).toEqual([]);
    // …while everything it does declare still parses.
    expect(s.members).toEqual(['asumi-sena']);
    expect(s.branch).toBe('JP');
    expect(s.platform).toBe('twitch');
  });

  it('offers game on every streams status, and not where it is undeclared', () => {
    for (const status of STREAMS_STATUSES) {
      expect(parseArchiveFilters({ game: '雑談' }, streamsFacetSpec(status)).game).toBe('雑談');
    }
    expect(parseArchiveFilters({ game: '雑談' }, HISTORY_FACETS).game).toBeNull();
  });

  it('drops every time shape on a surface with no time facet', () => {
    const s = parseArchiveFilters(
      { range: '3m', year: '2024', from: '2024-01-01', to: '2024-06-30' },
      STREAMS_UPCOMING_FACETS,
    );
    expect([s.range, s.year, s.from, s.to]).toEqual([null, null, null, null]);
  });

  it('accepts both legacy range vocabularies everywhere', () => {
    // The retired /category shipped 7d|1m|3m|1y and the channel archive
    // 1m|3m|6m; both sets of links redirect here and exist in the wild, so
    // the union parses either on every surface that offers time.
    expect(parseArchiveFilters({ range: '6m' }, STREAMS_PAST_FACETS).range).toBe('6m');
    expect(parseArchiveFilters({ range: '7d' }, STREAMS_PAST_FACETS).range).toBe('7d');
    expect(parseArchiveFilters({ range: '6m' }, HISTORY_FACETS).range).toBe('6m');
  });

  it('declares no controls for a playlist', () => {
    const s = parseArchiveFilters({ range: '3m', sort: 'long', platform: 'twitch' }, PLAYLIST_FACETS);
    expect(hasArchiveFilters(s)).toBe(false);
    expect(s.sort).toBe('new');
  });
});

/** The dictionary stand-in every label test uses: echoes the key so an
 *  assertion can name the key it expects rather than a locale's wording. */
const echo = (key: string, values?: Record<string, string | number>) =>
  values ? `${key}:${JSON.stringify(values)}` : key;

describe('3d range', () => {
  it('parses on every surface that offers time', () => {
    expect(parseArchiveFilters({ range: '3d' }).range).toBe('3d');
    expect(parseArchiveFilters({ range: '3d' }, HISTORY_FACETS).range).toBe('3d');
    expect(parseArchiveFilters({ range: '3d' }, STREAMS_PAST_FACETS).range).toBe('3d');
  });

  it('round-trips through the href', () => {
    const state = { ...EMPTY_ARCHIVE_FILTERS, range: '3d' as const };
    const href = buildArchiveHref('/streams', state);
    expect(href).toBe('/streams?range=3d');
    const params = Object.fromEntries(new URL(href, 'https://x.test').searchParams);
    expect(parseArchiveFilters(params)).toEqual(state);
  });
});

describe('parseStreamsStatus', () => {
  it('treats no segment as the archive — the canonical /streams', () => {
    expect(parseStreamsStatus(undefined)).toBe('past');
    expect(parseStreamsStatus([])).toBe('past');
  });

  it('accepts each status as a single segment, past included as an alias', () => {
    expect(parseStreamsStatus(['past'])).toBe('past');
    expect(parseStreamsStatus(['live'])).toBe('live');
    expect(parseStreamsStatus(['upcoming'])).toBe('upcoming');
  });

  it('rejects anything else so the page can 404 instead of guessing', () => {
    expect(parseStreamsStatus(['x'])).toBeNull();
    expect(parseStreamsStatus(['live', 'x'])).toBeNull();
    expect(parseStreamsStatus(['past', 'live'])).toBeNull();
    // Exact match: a second spelling of the same page is a second CDN entry.
    expect(parseStreamsStatus(['Live'])).toBeNull();
  });
});

describe('streamsBasePath', () => {
  it('keeps past segment-less and gives the others their segment', () => {
    expect(streamsBasePath('past')).toBe('/streams');
    expect(streamsBasePath('live')).toBe('/streams/live');
    expect(streamsBasePath('upcoming')).toBe('/streams/upcoming');
  });

  it('round-trips with the parser for every status', () => {
    for (const status of STREAMS_STATUSES) {
      const segments = streamsBasePath(status).split('/').filter(Boolean).slice(1);
      expect(parseStreamsStatus(segments)).toBe(status);
    }
  });
});

describe('streamsFacetSpec', () => {
  it('keeps time, length, markers and sort off the live and upcoming tabs', () => {
    for (const spec of [STREAMS_LIVE_FACETS, STREAMS_UPCOMING_FACETS]) {
      const s = parseArchiveFilters(
        { range: '3d', year: '2024', dur: 'short', flag: 'sub', sort: 'long' },
        spec,
      );
      expect([s.range, s.year, s.from, s.to]).toEqual([null, null, null, null]);
      expect(s.durations).toEqual([]);
      expect(s.flags).toEqual([]);
      expect(s.sort).toBe('new');
    }
    expect(STREAMS_LIVE_FACETS.pager).toBe('none');
    expect(STREAMS_UPCOMING_FACETS.pager).toBe('pages');
  });

  it('offers member on every tab so a narrowed member survives a flip', () => {
    for (const status of STREAMS_STATUSES) {
      expect(parseArchiveFilters({ member: 'asumi-sena' }, streamsFacetSpec(status)).members).toEqual([
        'asumi-sena',
      ]);
    }
  });
});

describe('forStreamsStatus', () => {
  const past: ArchiveFilterState = {
    range: '3d',
    year: null,
    from: null,
    to: null,
    platform: 'twitch',
    branch: 'EN',
    game: 'apex',
    members: ['asumi-sena', 'kaga-sumire'],
    durations: ['long'],
    flags: ['sub', 'collab'],
    sort: 'old',
    page: 7,
  };

  it('drops the past-only facets and resets the page on the way to live', () => {
    const live = forStreamsStatus(past, 'live');
    expect([live.range, live.year, live.from, live.to]).toEqual([null, null, null, null]);
    expect(live.durations).toEqual([]);
    expect(live.flags).toEqual([]);
    expect(live.sort).toBe('new');
    expect(live.page).toBe(1);
  });

  it('carries the shared facets over to live', () => {
    const live = forStreamsStatus(past, 'live');
    expect(live.game).toBe('apex');
    expect(live.platform).toBe('twitch');
    expect(live.branch).toBe('EN');
    expect(live.members).toEqual(['asumi-sena', 'kaga-sumire']);
  });

  it('produces state the target spec would parse back unchanged', () => {
    // The tab href is built from this state; if the target page's parser
    // then dropped something, the link and the page would disagree.
    for (const status of STREAMS_STATUSES) {
      const state = forStreamsStatus(past, status);
      const href = buildArchiveHref(streamsBasePath(status), state);
      const params = Object.fromEntries(new URL(href, 'https://x.test').searchParams);
      expect(parseArchiveFilters(params, streamsFacetSpec(status))).toEqual(state);
    }
  });

  it('drops a custom range and a year too, not only a rolling window', () => {
    const custom = forStreamsStatus({ ...past, range: null, from: '2024-01-01', to: '2024-06-30' }, 'upcoming');
    expect([custom.from, custom.to]).toEqual([null, null]);
    const year = forStreamsStatus({ ...past, range: null, year: 2025 }, 'upcoming');
    expect(year.year).toBeNull();
  });

  it('keeps the shared facets on the way back to past', () => {
    const live: ArchiveFilterState = {
      ...EMPTY_ARCHIVE_FILTERS,
      game: '雑談',
      platform: 'youtube',
      branch: 'JP',
      members: ['kaga-sumire'],
    };
    const back = forStreamsStatus(live, 'past');
    expect(back).toEqual({ ...live, page: 1 });
  });

  it('is a no-op on a state already shaped for the target', () => {
    expect(forStreamsStatus({ ...past, page: 1 }, 'past')).toEqual({ ...past, page: 1 });
  });
});

describe('archiveTokenLabel with a game list', () => {
  const games: readonly ArchiveGameOption[] = [
    { value: '雑談', label: 'Chatting' },
    { value: 'apex', label: 'Apex Legends', count: 120 },
  ];

  it('resolves a game token to the option label', () => {
    const [token] = listArchiveTokens({ ...EMPTY_ARCHIVE_FILTERS, game: '雑談' });
    expect(archiveTokenLabel(token!, [], echo, games)).toBe('Chatting');
  });

  it('falls back to the raw value when the list does not know it', () => {
    // An LLM game name is its own display form, so unknown is not wrong.
    const [token] = listArchiveTokens({ ...EMPTY_ARCHIVE_FILTERS, game: 'Stardew Valley' });
    expect(archiveTokenLabel(token!, [], echo, games)).toBe('Stardew Valley');
  });

  it('falls back to the raw value when no list is passed', () => {
    // /category and the channel archive never had a list; they must keep
    // labelling exactly as before.
    const [token] = listArchiveTokens({ ...EMPTY_ARCHIVE_FILTERS, game: '雑談' });
    expect(archiveTokenLabel(token!, [], echo)).toBe('雑談');
  });

  it('leaves every other kind untouched by the list', () => {
    const tokens = listArchiveTokens({
      ...EMPTY_ARCHIVE_FILTERS,
      platform: 'twitch',
      members: ['asumi-sena'],
    });
    const members = [
      { slug: 'asumi-sena', displayName: '胡桃のあ', avatarUrl: null, country: null, count: 3 },
    ];
    expect(tokens.map((tk) => archiveTokenLabel(tk, members, echo, games))).toEqual([
      'Twitch',
      '胡桃のあ',
    ]);
  });
});
