// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashParamsString, hrefWithHash, readHashParams, useUrlHashState } from './use-url-hash-state';

describe('hash state helpers', () => {
  it('drops empty values so the default view has no fragment', () => {
    expect(hashParamsString({ q: '', sort: null, page: undefined })).toBe('');
    expect(hashParamsString({ q: 'apex legends', sort: 'name', page: '3' })).toBe('q=apex+legends&sort=name&page=3');
  });

  it('round-trips through the fragment', () => {
    const params = readHashParams(`#${hashParamsString({ q: 'ぶいすぽ & co', status: 'live' })}`);
    expect(params.get('q')).toBe('ぶいすぽ & co');
    expect(params.get('status')).toBe('live');
    expect(readHashParams('').get('q')).toBeNull();
  });

  it('replaces only the fragment of an href', () => {
    expect(hrefWithHash('https://x/en/category?game=a#q=old', 'q=new')).toBe('https://x/en/category?game=a#q=new');
    expect(hrefWithHash('https://x/channels#q=old', '')).toBe('https://x/channels');
  });
});

describe('useUrlHashState', () => {
  let root: Root;
  let host: HTMLDivElement;
  let setQuery: (value: string) => void = () => {};

  function Probe() {
    const [q, setQ] = useState('');
    setQuery = setQ;
    const restored = useUrlHashState({ q }, (params) => setQ(params.get('q') ?? ''));
    return <span>{restored ? `ready:${q}` : 'pending'}</span>;
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    window.history.replaceState(null, '', '/');
    vi.unstubAllGlobals();
  });

  it('restores from the fragment on mount without wiping it, then mirrors changes', () => {
    window.history.replaceState(null, '', '/category#q=apex');
    const replace = vi.spyOn(window.history, 'replaceState');
    act(() => root.render(<Probe />));
    expect(host.textContent).toBe('ready:apex');
    expect(window.location.hash).toBe('#q=apex');
    expect(replace).not.toHaveBeenCalled();

    act(() => setQuery('valorant'));
    expect(window.location.hash).toBe('#q=valorant');
    act(() => setQuery(''));
    expect(window.location.href.endsWith('/category')).toBe(true);
    expect(replace).toHaveBeenCalledTimes(2);
  });
});
