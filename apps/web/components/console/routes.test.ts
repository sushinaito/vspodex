import { describe, expect, it } from 'vitest';
import { isConsoleRoute, pathToActive } from './routes';

describe('pathToActive', () => {
  it('maps the home feed to its own nav item', () => {
    expect(pathToActive('/')).toBe('home');
  });

  it('keeps the unified streams page on the rail without a nav item', () => {
    // A route that falls through to `null` makes <ConsoleSidebar> and
    // <ConsoleMobileNav> render nothing — the "see all" pages linked from the
    // home feed's section headers once had no navigation at all. 'streams' is
    // a key no NavItem owns (owner decision: a sidebar entry duplicated Home),
    // so the rail renders and nothing is highlighted, like /category.
    expect(pathToActive('/streams')).toBe('streams');
    expect(pathToActive('/streams/live')).toBe('streams');
    expect(pathToActive('/streams/upcoming')).toBe('streams');
    expect(pathToActive('/streams/past')).toBe('streams');
    expect(pathToActive('/streams?range=3d&member=kaga-sumire')).toBe('streams');
    expect(pathToActive('/en/streams/live')).toBe('streams');
    expect(isConsoleRoute('/streams')).toBe(true);
    // Not a prefix match on the word: nothing else starts with /streams.
    expect(pathToActive('/streamsx')).toBeNull();
  });

  it('no longer knows the retired /filter/* views (middleware 308s them)', () => {
    expect(pathToActive('/filter/live')).toBeNull();
  });

  it('renders the rail on /category without highlighting a nav item', () => {
    // 'category' is deliberately a key no NavItem owns (same treatment as
    // '/search' and '/songs'): the rail shows up, but browsing a game's
    // archive doesn't light up "Live".
    expect(pathToActive('/category')).toBe('category');
    expect(pathToActive('/category?game=apex')).toBe('category');
    expect(isConsoleRoute('/category')).toBe(true);
  });

  it('gives watch history its own nav item', () => {
    // Must not fall through to null — a bare /history with no sidebar was the
    // failure mode every new Console route hits (see the /filter case above).
    expect(pathToActive('/history')).toBe('history');
    expect(isConsoleRoute('/history')).toBe(true);
  });

  it('keeps update notes in the shell in every locale', () => {
    for (const prefix of ['', '/en', '/ja', '/zh-Hant', '/zh-Hans']) {
      expect(pathToActive(`${prefix}/updates`)).toBe('updates');
    }
    expect(pathToActive('/updates-secret')).toBeNull();
  });

  it('highlights News & events in every locale and leaves unknown /events/* paths off the rail', () => {
    for (const prefix of ['', '/en', '/ja', '/zh-Hant', '/zh-Hans']) {
      expect(pathToActive(`${prefix}/events`)).toBe('events');
      expect(pathToActive(`${prefix}/events/cr-cup-apex-11`)).toBeNull();
      expect(pathToActive(`${prefix}/events/cr-cup-apex-11/watch`)).toBeNull();
    }
    expect(pathToActive('/eventsx')).toBeNull();
  });

  it('leaves non-Console routes without a rail', () => {
    expect(pathToActive('/watch/youtube/abc123')).toBeNull();
    expect(pathToActive('/admin/streams')).toBeNull();
    expect(pathToActive('/login')).toBeNull();
  });
});
