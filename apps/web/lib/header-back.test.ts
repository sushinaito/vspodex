// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import {
  fallbackHrefForPath,
  normalizeHeaderPath,
  trackHeaderHistory,
  resolveHeaderBackAction,
  showsHeaderBack,
} from './header-back';

describe('normalizeHeaderPath', () => {
  it('strips the rewritten locale segment', () => {
    expect(normalizeHeaderPath('/en/watch/youtube/abc')).toBe('/watch/youtube/abc');
    expect(normalizeHeaderPath('/zh-Hant/clips/channel/UCabc')).toBe('/clips/channel/UCabc');
  });

  it('treats a trailing slash as the same page', () => {
    expect(normalizeHeaderPath('/clips/')).toBe('/clips');
  });
});

describe('showsHeaderBack', () => {
  it('hides on destinations the mobile bar and logo already cover', () => {
    expect(showsHeaderBack('/')).toBe(false);
    expect(showsHeaderBack('/en')).toBe(false);
    expect(showsHeaderBack('/clips')).toBe(false);
    expect(showsHeaderBack('/music')).toBe(false);
    expect(showsHeaderBack('/channels')).toBe(false);
    expect(showsHeaderBack('/playlist')).toBe(false);
    expect(showsHeaderBack('/streams')).toBe(false);
    expect(showsHeaderBack('/streams/live')).toBe(false);
  });

  it('shows on nested pages, including in-site watch', () => {
    expect(showsHeaderBack('/watch/youtube/abc')).toBe(true);
    expect(showsHeaderBack('/en/watch/youtube/abc')).toBe(true);
    expect(showsHeaderBack('/clips/channel/UCabc')).toBe(true);
    expect(showsHeaderBack('/channel/shinomiya-runa')).toBe(true);
    expect(showsHeaderBack('/settings')).toBe(true);
  });
});

describe('fallbackHrefForPath', () => {
  it('sends clipper profiles back to the clips feed', () => {
    expect(fallbackHrefForPath('/clips/channel/UCabc')).toBe('/clips');
  });

  it('does not guess /clips for a watch URL', () => {
    expect(fallbackHrefForPath('/watch/youtube/abc')).toBe('/');
  });

  it('sends channel profiles to the directory', () => {
    expect(fallbackHrefForPath('/channel/shinomiya-runa')).toBe('/channels');
  });
});

describe('history entry tracking', () => {
  let stop: (() => void) | undefined;
  afterEach(() => { stop?.(); stop = undefined; });
  const action = () => resolveHeaderBackAction(location.pathname, history.state, location.href);
  const setup = (path = '/clips?q=before') => {
    history.replaceState({ __NA: true, tree: 'preserved' }, '', path);
    stop = trackHeaderHistory();
  };
  const traverse = async (direction: 'back' | 'forward') => {
    await new Promise<void>(resolve => {
      window.addEventListener('popstate', () => resolve(), { once: true });
      history[direction]();
    });
  };

  it('uses a section replacement for a cold open even with older tab history', () => {
    setup('/clips/channel/abc');
    expect(action()).toEqual({ kind: 'replace', href: '/clips' });
    expect(history.state).toMatchObject({ __NA: true, tree: 'preserved' });
  });

  it('goes back through query-only entries and never mistakes the first entry for a forward visit', async () => {
    setup();
    history.pushState({ __NA: true, tree: 'new' }, '', '/clips?q=after');
    history.pushState({ __NA: true }, '', '/watch/youtube/abc');
    expect(action()).toEqual({ kind: 'back' });
    await traverse('back');
    expect(location.search).toBe('?q=after');
    expect(action()).toEqual({ kind: 'back' });
    await traverse('back');
    expect(location.search).toBe('?q=before');
    expect(action()).toEqual({ kind: 'replace', href: '/' });
    await traverse('forward');
    expect(action()).toEqual({ kind: 'back' });
  });

  it('tracks native skip links without promoting the original entry on Back/Forward', async () => {
    setup('/privacy');
    history.pushState({ __NA: true, tree: 'terms' }, '', '/terms');
    const anchor = document.createElement('a');
    anchor.href = '#main';
    document.body.append(anchor);
    await new Promise<void>(resolve => {
      window.addEventListener('hashchange', () => resolve(), { once: true });
      anchor.click();
    });
    anchor.remove();
    expect(location.hash).toBe('#main');
    expect(history.state).toMatchObject({ __NA: true, tree: 'terms' });
    expect(action()).toEqual({ kind: 'back' });
    history.pushState({ __NA: true }, '', '/watch/youtube/abc');
    expect(action()).toEqual({ kind: 'back' });
    await traverse('back');
    expect(location.hash).toBe('#main');
    expect(action()).toEqual({ kind: 'back' });
    await traverse('back');
    expect(location.pathname + location.hash).toBe('/terms');
    expect(action()).toEqual({ kind: 'back' });
    await traverse('back');
    expect(location.pathname).toBe('/privacy');
    expect(action()).toEqual({ kind: 'replace', href: '/' });
    await traverse('forward');
    await traverse('forward');
    expect(location.hash).toBe('#main');
    expect(action()).toEqual({ kind: 'back' });
  });

  it('does not infer a push when a later listener cancels and replaces a fragment', async () => {
    setup('/privacy');
    const anchor = document.createElement('a');
    anchor.href = '#main';
    document.body.append(anchor);
    const cancelAndReplace = (event: MouseEvent) => {
      event.preventDefault();
      location.replace(anchor.href);
    };
    window.addEventListener('click', cancelAndReplace);
    try {
      await new Promise<void>(resolve => {
        window.addEventListener('hashchange', () => resolve(), { once: true });
        anchor.click();
      });
      expect(location.hash).toBe('#main');
      expect(action()).toEqual({ kind: 'replace', href: '/' });
    } finally {
      window.removeEventListener('click', cancelAndReplace);
      anchor.remove();
    }
  });

  it('preserves a predecessor on reload/remount and through router replacements', () => {
    setup();
    history.pushState({ __NA: true }, '', '/watch/youtube/abc');
    stop?.();
    stop = trackHeaderHistory();
    expect(action()).toEqual({ kind: 'back' });
    history.replaceState({ __NA: true, tree: 'replacement' }, '', '/watch/youtube/abc?t=20');
    expect(action()).toEqual({ kind: 'back' });
    expect(history.state).toMatchObject({ __NA: true, tree: 'replacement' });
  });

  it('does not inherit a predecessor from a previous document or stale copied state', () => {
    setup();
    history.pushState({}, '', '/watch/youtube/abc');
    expect(resolveHeaderBackAction('/watch/youtube/def', history.state, location.origin + '/watch/youtube/def'))
      .toEqual({ kind: 'replace', href: '/' });
  });
});
