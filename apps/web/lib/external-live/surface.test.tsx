// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, hydrateRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { I18nProvider } from '@/components/i18n-provider';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { ExternalLivePage } from '@/app/[locale]/live/external/[streamerId]/[platform]/surface';
import type { ExternalLiveSnapshot, ExternalLiveInterest } from './types';
import { createExternalLiveDispatcher } from './cache';
vi.mock('@/app/[locale]/watch/[platform]/[videoId]/_player-surface', () => ({
  PlayerSurface: ({ primary }: { primary: { videoId: string } }) => (
    <iframe title="player" data-video={primary.videoId} />
  ),
}));
vi.mock('@/app/[locale]/watch/[platform]/[videoId]/_chat', () => ({
  Chat: ({ primary }: { primary: { videoId: string } }) => (
    <div data-chat={primary.videoId} />
  ),
}));
vi.mock('next/link', () => ({
  default: ({
    prefetch: _prefetch,
    ...props
  }: React.ComponentProps<'a'> & { prefetch?: boolean }) => {
    void _prefetch;
    return <a {...props} />;
  },
}));
let root: Root, host: HTMLDivElement;
const fetcher = vi.fn();
const initial: ExternalLiveSnapshot = {
  id: '11111111-1111-4111-8111-111111111111',
  platform: 'youtube',
  platforms: ['youtube', 'twitch'],
  displayName: 'Fixture',
  handle: 'fixture',
  avatarUrl: null,
  channelUrl: null,
  state: 'checking',
  checkedAt: null,
  revision: '0',
  broadcast: null,
};
const snapshot = (
  revision: string,
  video = 'ABCDEFGHIJK',
): ExternalLiveSnapshot => ({
  ...initial,
  state: 'live',
  revision,
  broadcast: {
    id: '22222222-2222-4222-8222-222222222222',
    videoId: video,
    title: video,
    status: 'live',
    thumbnailUrl: null,
    start: null,
  },
});
async function mount(value = initial, interest?: ExternalLiveInterest) {
  await act(async () =>
    root.render(<ExternalLivePage initial={value} initialInterest={interest} locale="en" />),
  );
}
async function tick(value: unknown, status = 200) {
  fetcher.mockResolvedValue(new Response(JSON.stringify(value), { status }));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000);
  });
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', fetcher);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  fetcher.mockReset();
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: 'visible',
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it('checks → live → restart updates player/chat/title, errors preserve playback, verified offline clears it', async () => {
  await mount();
  expect(host.querySelector('iframe')).toBeNull();
  await tick(snapshot('1'));
  expect(host.querySelector('iframe')?.getAttribute('data-video')).toBe(
    'ABCDEFGHIJK',
  );
  await tick(snapshot('2', 'NEWVIDEO123'));
  expect(host.querySelector('iframe')?.getAttribute('data-video')).toBe(
    'NEWVIDEO123',
  );
  expect(host.querySelector('[data-chat]')?.getAttribute('data-chat')).toBe(
    'NEWVIDEO123',
  );
  expect(host.querySelector('h1')?.textContent).toBe('NEWVIDEO123');
  await tick({}, 503);
  expect(host.querySelector('iframe')?.getAttribute('data-video')).toBe(
    'NEWVIDEO123',
  );
  expect(host.textContent).toContain('temporarily unavailable');
  await tick({ ...snapshot('3'), state: 'offline', broadcast: null });
  expect(host.querySelector('iframe')).toBeNull();
});
it('opens Twitch before discovery and retains the same channel player on restart and provider failure', async () => {
  await mount({ ...initial, platform: 'twitch' });
  const player = host.querySelector('iframe');
  expect(player?.getAttribute('data-video')).toBe('fixture');
  await tick({ ...snapshot('1'), platform: 'twitch' });
  await tick({ ...snapshot('2', '123456789'), platform: 'twitch' });
  await tick({}, 503);
  expect(host.querySelector('iframe')).toBe(player);
});
it('rejects older revisions, wrong identities and oversized responses', async () => {
  await mount(snapshot('5', 'NEWVIDEO123'));
  await tick(snapshot('4'));
  expect(host.querySelector('iframe')?.getAttribute('data-video')).toBe(
    'NEWVIDEO123',
  );
  await tick({ ...snapshot('6'), id: '33333333-3333-4333-8333-333333333333' });
  expect(host.querySelector('iframe')?.getAttribute('data-video')).toBe(
    'NEWVIDEO123',
  );
  await tick({ text: 'x'.repeat(8192) });
  expect(host.querySelector('iframe')?.getAttribute('data-video')).toBe(
    'NEWVIDEO123',
  );
});
it('does not poll hidden pages and removes embeds when approval disappears', async () => {
  await mount({ ...initial, platform: 'twitch' });
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: 'hidden',
  });
  await tick(snapshot('1'));
  expect(fetcher).not.toHaveBeenCalled();
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: 'visible',
  });
  await tick({}, 404);
  expect(host.querySelector('iframe')).toBeNull();
});

it('hydrates a checked timestamp across server and browser timezones without replacing the page', async () => {
  await act(async () => root.unmount());
  const checkedAt = '2026-09-16T00:10:15.000Z';
  const page = <I18nProvider locale="en"><ExternalLivePage initial={{...initial, checkedAt}} locale="en" /></I18nProvider>;
  // Model the environment-dependent call that caused the hosted mismatch.
  const nativeFormat = Date.prototype.toLocaleString;
  let timeZone = 'UTC';
  const format = vi.spyOn(Date.prototype, 'toLocaleString').mockImplementation(function (this: Date, locale, options) {
    return nativeFormat.call(this, locale, {...options, timeZone});
  });
  const recoverable = vi.fn();
  try {
    host.innerHTML = renderToString(page);
    const article = host.querySelector('article');
    timeZone = 'America/Los_Angeles';
    await act(async () => { root = hydrateRoot(host, page, {onRecoverableError: recoverable}); });
    expect(recoverable).not.toHaveBeenCalled();
    expect(host.querySelector('article')).toBe(article);
    expect(host.querySelector('time')?.getAttribute('datetime')).toBe(checkedAt);
    expect(host.querySelector('time')?.textContent).not.toBe('');
  } finally { format.mockRestore(); }
});

it.each(['checking','offline','unavailable'] as const)('renders useful %s content instead of a blank player',async(state)=>{
  await mount({...initial,state,channelUrl:'https://www.youtube.com/@fixture'});
  expect(host.querySelector('iframe')).toBeNull();
  const empty=host.querySelector('.ts-external-live-empty');
  expect(empty?.textContent).toContain('Fixture');
  expect(empty?.textContent).toContain('does not speed up');
  expect(empty?.querySelector('a')?.getAttribute('href')).toBe('https://www.youtube.com/@fixture');
});
it('keeps snapshots read-only and renews stale viewer demand at most once per twenty minutes',async()=>{
  fetcher.mockImplementation(async(_url,options)=>options?.method==='POST'
    ? new Response(JSON.stringify({status:'queued',retryAfterSeconds:1200}),{status:202}) : new Response(JSON.stringify(initial)));
  await mount(initial,{status:'queued',retryAfterSeconds:1200});
  await act(async()=>vi.advanceTimersByTimeAsync(19*60_000));
  expect(fetcher.mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(0);
  await act(async()=>vi.advanceTimersByTimeAsync(60_000));
  expect(fetcher.mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(1);
  await act(async()=>vi.advanceTimersByTimeAsync(19*60_000));
  expect(fetcher.mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(1);
});


it('renews a returning viewer at the evidence expiry instead of twenty minutes after mount', async () => {
  const checkedAt = new Date(Date.now()-19*60_000).toISOString();
  const value = {...initial,state:'offline' as const,checkedAt};
  fetcher.mockImplementation(async (_url,options) => options?.method==='POST'
    ? new Response(JSON.stringify({status:'queued',retryAfterSeconds:1200}),{status:202}) : new Response(JSON.stringify(value)));
  await mount(value);
  await act(async()=>vi.advanceTimersByTimeAsync(30_000));
  expect(fetcher.mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(0);
  await act(async()=>vi.advanceTimersByTimeAsync(30_000));
  expect(fetcher.mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(1);
  await act(async()=>vi.advanceTimersByTimeAsync(19*60_000));
  expect(fetcher.mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(1);
});


it('defers the expiry-aligned renewal if another viewer already refreshed the evidence', async () => {
  const value = {...initial,state:'offline' as const,checkedAt:new Date(Date.now()-19*60_000).toISOString()};
  const fresh = {...value,checkedAt:new Date().toISOString(),revision:'1'};
  fetcher.mockResolvedValue(new Response(JSON.stringify(fresh)));
  await mount(value);
  // Return a new response each time, so the body is consumed exactly once.
  fetcher.mockImplementation(async () => new Response(JSON.stringify(fresh)));
  await act(async()=>vi.advanceTimersByTimeAsync(19*60_000));
  expect(fetcher.mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(0);
});


it('retries a deferred admission near its deadline instead of sleeping twenty minutes',async()=>{
  const value={...initial,state:'unavailable' as const,checkedAt:new Date(Date.now()-40*60_000).toISOString()};
  let posts=0;
  fetcher.mockImplementation(async(_url,options)=>options?.method==='POST'
    ? new Response(JSON.stringify(++posts===1 ? {status:'deferred',retryAfterSeconds:30} : {status:'queued',retryAfterSeconds:1200}),{status:posts===1?200:202})
    : new Response(JSON.stringify(value)));
  await mount(value);
  await act(async()=>vi.advanceTimersByTimeAsync(30_000));
  expect(posts).toBe(1);
  await act(async()=>vi.advanceTimersByTimeAsync(30_000));
  expect(posts).toBe(2);
  await act(async()=>vi.advanceTimersByTimeAsync(19*60_000));
  expect(posts).toBe(2);
});
it('uses the server page-entry deferral when evidence has already expired',async()=>{
  fetcher.mockImplementation(async(_url,options)=>options?.method==='POST'
    ? new Response(JSON.stringify({status:'queued',retryAfterSeconds:1200}),{status:202}) : new Response(JSON.stringify(initial)));
  await mount(initial,{status:'deferred',retryAfterSeconds:90});
  await act(async()=>vi.advanceTimersByTimeAsync(60_000));
  expect(fetcher.mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(0);
  await act(async()=>vi.advanceTimersByTimeAsync(30_000));
  expect(fetcher.mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(1);
});
it.each(['503','network','invalid'] as const)('backs off and retries %s admission failures without discarding good snapshots',async(kind)=>{
  let posts=0;
  fetcher.mockImplementation(async(_url,options)=>{
    if(options?.method!=='POST') return new Response(JSON.stringify(initial));
    posts++;
    if(kind==='network') throw new Error('network');
    return kind==='503' ? new Response(null,{status:503}) : new Response('{}',{status:202});
  });
  await mount();
  await act(async()=>vi.advanceTimersByTimeAsync(30_000));
  expect(posts).toBe(1);
  await act(async()=>vi.advanceTimersByTimeAsync(30_000));
  expect(posts).toBe(1);
  await act(async()=>vi.advanceTimersByTimeAsync(30_000));
  expect(posts).toBe(2);
  await act(async()=>vi.advanceTimersByTimeAsync(120_000));
  expect(posts).toBe(3);
  expect(host.textContent).not.toContain('temporarily unavailable');
});
it('caps repeated short deferrals at twelve POST attempts per rolling hour',async()=>{
  fetcher.mockImplementation(async(_url,options)=>options?.method==='POST'
    ? new Response(JSON.stringify({status:'deferred',retryAfterSeconds:30})) : new Response(JSON.stringify(initial)));
  await mount();
  await act(async()=>vi.advanceTimersByTimeAsync(60*60_000));
  expect(fetcher.mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(12);
  await act(async()=>vi.advanceTimersByTimeAsync(30_000));
  expect(fetcher.mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(13);
});

it('renews due interest even when snapshot GETs are locally throttled', async () => {
  fetcher.mockImplementation(async (_url, options) => options?.method === 'POST'
    ? new Response(JSON.stringify({status:'queued',retryAfterSeconds:1200}), {status:202})
    : new Response(null, {status:503}));
  await mount();
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(fetcher.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1);
  await act(async () => vi.advanceTimersByTimeAsync(19*60_000));
  expect(fetcher.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1);
});

it('renews through the real dispatcher during an hour of offset competing reads', async () => {
  const started = Date.now();
  let queries = 0;
  const admitted: number[] = [];
  const dispatch = createExternalLiveDispatcher(async key => {
    queries += key.startsWith('interest:') ? 2 : 1;
    if (key === 'interest:target') admitted.push(Date.now()-started);
    // Real asynchronous reads finish after the next interval's refill boundary.
    await new Promise(resolve => setTimeout(resolve, 50));
    return key.startsWith('interest:') ? {status:'queued',retryAfterSeconds:1200} : initial;
  });
  const burst = Promise.allSettled(Array.from({length:16}, (_, i) => dispatch(`read:burst-${i}`)));
  await vi.advanceTimersByTimeAsync(50);
  await burst;
  const spendReserve = dispatch('interest:initial');
  await vi.advanceTimersByTimeAsync(50);
  await spendReserve;
  fetcher.mockImplementation(async (_url, options) => {
    try {
      return new Response(JSON.stringify(await dispatch(options?.method === 'POST' ? 'interest:target' : 'read:target')));
    } catch { return new Response(null, {status:503}); }
  });
  await mount();
  // Competitor is offset by 15s from the mounted page's 30s interval.
  let competitor: ReturnType<typeof setInterval> | undefined;
  const start = setTimeout(() => {
    void dispatch('read:competitor').catch(() => undefined);
    competitor = setInterval(() => { void dispatch('read:competitor').catch(() => undefined); }, 30_000);
  }, 15_000);
  try {
    await act(async () => vi.advanceTimersByTimeAsync(60*60_000));
    expect(admitted.length).toBeGreaterThanOrEqual(3);
    expect(admitted[0]).toBeLessThan(2*60_000);
    expect(fetcher.mock.calls.filter(([, options]) => options?.method === 'POST').length).toBeLessThanOrEqual(12);
    expect(queries).toBeLessThanOrEqual(16+Math.floor((Date.now()-started)/30_000));
  } finally {
    clearTimeout(start);
    clearInterval(competitor);
  }
});

it('does not let a cached older revision suppress due interest', async () => {
  fetcher.mockImplementation(async (_url, options) => options?.method === 'POST'
    ? new Response(JSON.stringify({status:'queued',retryAfterSeconds:1200}))
    : new Response(JSON.stringify({...initial, revision:'0'})));
  await mount({...initial, revision:'1'});
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(fetcher.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1);
});
