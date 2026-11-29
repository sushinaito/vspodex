import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WatchPage, { generateMetadata, maxDuration } from './page';
import { REQUIRED_READ_DEADLINE_MS, WatchReadTimeoutError } from './_required-deadline';
import type { ClipWatchData } from '@/lib/clips/queries';
import { ChatHighlights } from './_chat-highlights';
import { DeferredNotes } from './_deferred-notes';
import { MobileWatchLayout, MobileWatchPanel } from './_mobile-watch-layout';

const reads = vi.hoisted(() => ({
  stream: vi.fn(), external: vi.fn(), related: vi.fn(), session: vi.fn(), notes: vi.fn(),
  progress: vi.fn(), monitor: vi.fn(), highlights: vi.fn(), events: vi.fn(),
  collaborators: vi.fn(), externals: vi.fn(), activation: vi.fn(),
  clip: vi.fn(), source: vi.fn(), siblings: vi.fn(), cookies: vi.fn(), headers: vi.fn(),
}));
vi.mock('@/lib/streams/queries', () => ({
  getStreamByPlatformId: reads.stream, getExternalStreamByPlatformId: reads.external,
  listChannelStreams: reads.related,
}));
vi.mock('@/lib/auth/session', () => ({ getSession: reads.session }));
vi.mock('@/lib/notes/queries', () => ({ listStreamNotesForUser: reads.notes }));
vi.mock('@/lib/watch-history/queries', () => ({ getWatchProgress: reads.progress }));
vi.mock('@/lib/chat/queries', () => ({ getStreamMonitorSeries: reads.monitor, getStreamChatHighlights: reads.highlights }));
vi.mock('@/lib/events/ongoing', () => ({ getOngoingEventMultiViews: reads.events }));
vi.mock('@/lib/streams/multi-view-suggest', () => ({
  getLiveCollaboratorStreams: reads.collaborators, getExternalCollaboratorCandidates: reads.externals,
  extraCandidatesFromLiveCollaborators: () => [],
}));
vi.mock('@/lib/multi-view', () => ({ decodeMvParam: (raw: unknown) => raw ? { eventId: 'event' } : null }));
vi.mock('@/lib/streams/multi-view-deep-link', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/streams/multi-view-deep-link')>(),
  mergeWatchExtraCandidates: () => [], selectMvActivation: reads.activation,
}));
vi.mock('next/headers', () => ({ cookies: reads.cookies, headers: reads.headers }));
vi.mock('@/lib/route-params', () => ({ decodeRouteParam: (raw: string) => decodeURIComponent(raw) }));
vi.mock('@/lib/site-meta', () => ({ getRouteAlternates: () => ({}), SITE_NAME: 'Test', siteUrl: (path: string) => `https://example.test${path}` }));
vi.mock('@/lib/platform-links', () => ({ embedStreamUrl: () => 'https://example.test/embed', externalStreamUrl: () => 'https://example.test/video', platformLabel: () => 'YouTube' }));
vi.mock('@/lib/clips/queries', () => ({ getClipByPlatformId: reads.clip, getSourceStreamCard: reads.source, listSiblingClips: reads.siblings }));
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('not found'); } }));
vi.mock('next/link', () => ({ default: 'a' }));
vi.mock('@/components/game-chip', () => ({ GameChip: 'GameChip' }));
vi.mock('./_external-watch', () => ({ ExternalWatch: 'ExternalWatch' }));
vi.mock('@/components/local-time', () => ({ LocalTime: 'LocalTime' }));
vi.mock('@/components/stream-live-state', () => ({ StreamLiveState: 'StreamLiveState' }));
vi.mock('@/components/live-stream-pills', () => ({ LiveStatusPill: 'LiveStatusPill',  LiveViewerPill: 'LiveViewerPill' }));
vi.mock('./_chat', () => ({ Chat: 'Chat' }));
vi.mock('./_chat-controls', () => ({ ChatRestoreBar: 'ChatRestoreBar', ChatThemeButton: 'ChatThemeButton' }));
vi.mock('./_share-button', () => ({ ShareButton: 'ShareButton' }));
vi.mock('./_quick-actions', () => ({ WatchQuickActions: 'WatchQuickActions' }));
vi.mock('./_player-surface', () => ({ PlayerSurface: 'PlayerSurface' }));
vi.mock('./_stream-ended-banner', () => ({ StreamEndedBanner: 'StreamEndedBanner' }));
vi.mock('./_watch-progress', () => ({ WatchProgressReporter: 'WatchProgressReporter' }));
vi.mock('./_resume-prompt', () => ({ ResumePrompt: 'ResumePrompt' }));
vi.mock('./_collaborators', () => ({ CollaboratorsRow: 'CollaboratorsRow' }));
vi.mock('./_event-participation', () => ({ EventParticipationRow: 'EventParticipationRow' }));
vi.mock('./_description', () => ({ StreamDescription: 'StreamDescription' }));
vi.mock('./_multi-view-suggest-banner', () => ({ MultiViewSuggestBanner: 'MultiViewSuggestBanner' }));
vi.mock('./_next-up', () => ({ NextUpCard: 'NextUpCard' }));
vi.mock('./_clips', () => ({ WatchClips: 'WatchClips' }));
vi.mock('./_subtitles', () => ({ SubtitleStrip: 'SubtitleStrip' }));
vi.mock('./_clip-watch', () => ({ ClipWatch: 'ClipWatch' }));
vi.mock('./_notes', () => ({ NotesPanel: 'NotesPanel' }));
vi.mock('./_chat-highlights-panel', () => ({ ChatHighlightsPanel: 'ChatHighlightsPanel' }));
vi.mock('@/components/console/icon', () => ({ Icon: 'Icon' }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function flush() { for (let i = 0; i < 40; i++) await Promise.resolve(); }
function find(node: ReactNode, type: unknown): ReactElement<Record<string, unknown>> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) { const match = find(child, type); if (match) return match; }
  } else if (isValidElement<Record<string, unknown>>(node)) {
    if (node.type === type) return node;
    return find(node.props.children as ReactNode, type);
  }
}
function findAll(node: ReactNode, type: unknown): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap((child) => findAll(child, type));
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [
    ...(node.type === type ? [node] : []),
    ...findAll(node.props.children as ReactNode, type),
  ];
}
function findAllByName(node: ReactNode, name: string): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap((child) => findAllByName(child, name));
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [
    ...(typeof node.type === 'function' && node.type.name === name ? [node] : []),
    ...findAllByName(node.props.children as ReactNode, name),
  ];
}
const start = new Date('2026-09-01T00:00:00Z');
const row = {
  id: 'stream', platform: 'youtube', platformVideoId: 'video', status: 'live',
  channelPlatformHandle: 'channel', title: 'A live stream', description: null,
  thumbnailUrl: null, actualStartAt: start, actualEndAt: null, scheduledStartAt: null,
  concurrentViewers: 100, game: null,
  channel: { id: 'channel', slug: 'channel', displayName: 'Channel', avatarUrl: null, country: 'JP' },
};
const page = (searchParams: Record<string, string> = {}, platform = 'youtube', locale = 'en') => WatchPage({
  params: Promise.resolve({ locale, platform, videoId: 'video' }), searchParams: Promise.resolve(searchParams),
});
const panelProps = {
  streamId: 'stream', platform: 'youtube' as const, platformVideoId: 'video',
  locale: 'en' as const, streamStatus: 'live' as const, actualStartAt: start, actualEndAt: null,
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  reads.cookies.mockResolvedValue({ get: (name: string) => name === 'ts-locale' ? { value: 'ja' } : undefined });
  reads.headers.mockResolvedValue(new Headers({ 'accept-language': 'ja-JP' }));
  reads.stream.mockResolvedValue(row);
  reads.external.mockResolvedValue(null);
  reads.related.mockResolvedValue([]);
  reads.clip.mockResolvedValue(null);
  reads.source.mockResolvedValue(null);
  reads.siblings.mockResolvedValue([]);
  reads.session.mockResolvedValue({ profile: { id: 'viewer' } });
  reads.notes.mockResolvedValue([]);
  reads.progress.mockResolvedValue(null);
  reads.monitor.mockResolvedValue(null);
  reads.highlights.mockResolvedValue(null);
  reads.events.mockResolvedValue([]);
  reads.collaborators.mockResolvedValue([]);
  reads.externals.mockResolvedValue([]);
  reads.activation.mockReturnValue(null);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('watch primary render budget', () => {
  it('renders the primary without waiting for notes or monitor, starting each read once', async () => {
    const notes = deferred<never[]>();
    const monitor = deferred<null>();
    reads.notes.mockReturnValue(notes.promise);
    reads.monitor.mockReturnValue(monitor.promise);
    let result: ReactNode;
    const pending = page().then((value) => { result = value; });
    await flush();
    expect(result!).toBeDefined();
    expect(find(result!, 'PlayerSurface')).toBeDefined();
    expect(reads.notes).toHaveBeenCalledTimes(1);
    expect(reads.monitor).toHaveBeenCalledTimes(1);
    const notesSlot = find(result!, DeferredNotes)!;
    const monitorSlot = find(result!, ChatHighlights)!;
    expect(notesSlot.props.initialNotes).toBeInstanceOf(Promise);
    expect(monitorSlot.props.monitor).toBeInstanceOf(Promise);
    notes.resolve([]); monitor.resolve(null);
    await pending;
    await expect(notesSlot.props.initialNotes).resolves.toEqual([]);
    await expect(monitorSlot.props.monitor).resolves.toBeNull();
  });

  it('settles optional hung reads at the existing 10-second deadline', async () => {
    reads.notes.mockReturnValue(new Promise(() => {}));
    reads.monitor.mockReturnValue(new Promise(() => {}));
    const result = await page();
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(find(result, DeferredNotes)!.props.initialNotes).resolves.toEqual([]);
    await expect(find(result, ChatHighlights)!.props.monitor).resolves.toBeNull();
  });

  it('contains optional rejections without losing the authenticated heartbeat', async () => {
    reads.notes.mockRejectedValue(new Error('notes unavailable'));
    reads.monitor.mockRejectedValue(new Error('chart unavailable'));
    const result = await page();
    expect(find(result, 'WatchProgressReporter')).toBeDefined();
    await expect(find(result, DeferredNotes)!.props.initialNotes).resolves.toEqual([]);
    await expect(find(result, ChatHighlights)!.props.monitor).resolves.toBeNull();
  });

  it('does not read private notes or progress for anonymous visitors', async () => {
    reads.session.mockResolvedValue(null);
    reads.stream.mockResolvedValue({ ...row, status: 'ended' });
    const result = await page();
    expect(reads.notes).not.toHaveBeenCalled();
    expect(reads.progress).not.toHaveBeenCalled();
    expect(find(result, DeferredNotes)!.props.signedIn).toBe(false);
    expect(find(result, 'WatchProgressReporter')).toBeUndefined();
  });

  it('keeps the explicit archive start and suppresses the unsolicited resume prompt', async () => {
    reads.stream.mockResolvedValue({ ...row, status: 'ended' });
    reads.progress.mockResolvedValue({ resumeSeconds: 400, durationSeconds: 1000 });
    const result = await page({ t: '1m30s' });
    expect((find(result, 'PlayerSurface')!.props.primary as { startSeconds: number }).startSeconds).toBe(90);
    expect(find(result, 'ResumePrompt')).toBeUndefined();
  });

  it('still waits for saved progress before presenting the archive resume prompt', async () => {
    reads.stream.mockResolvedValue({ ...row, status: 'ended' });
    const progress = deferred<{ resumeSeconds: number; durationSeconds: number }>();
    reads.progress.mockReturnValue(progress.promise);
    let complete = false;
    const pending = page().then((result) => { complete = true; return result; });
    await flush(); expect(complete).toBe(false);
    progress.resolve({ resumeSeconds: 400, durationSeconds: 1000 });
    expect(find(await pending, 'ResumePrompt')!.props.resumeSeconds).toBe(400);
  });

  it('keeps event activation in the player initialization gate', async () => {
    const events = deferred<Array<{ eventIds: string[] }>>();
    reads.events.mockReturnValue(events.promise);
    const activation = [{ kind: 'stream', candidateId: 'guest' }];
    vi.stubEnv('WATCH_COLLAB_REFRESH_ENABLED', '1');
    reads.activation.mockReturnValue({ activation, extraCandidates: [], externalCandidates: [] });
    let complete = false;
    const pending = page({ mv: 'selection' }).then((result) => { complete = true; return result; });
    await flush(); expect(complete).toBe(false);
    events.resolve([{ eventIds: ['event'] }]);
    const result = await pending;
    expect(find(result, 'PlayerSurface')!.props.initialActivation).toEqual(activation);
    expect(find(result, 'MultiViewSuggestBanner')!.props.allowInitialEntry).toBe(false);
  });

  it('does no monitor work for Twitch', async () => {
    reads.stream.mockResolvedValue({ ...row, platform: 'twitch' });
    await page({}, 'twitch');
    expect(reads.monitor).not.toHaveBeenCalled();
  });

  it('bounds the external event lookup and falls back to plain external playback', async () => {
    reads.stream.mockResolvedValue(null);
    reads.external.mockResolvedValue({ id: 'external', status: 'live' });
    reads.events.mockReturnValue(new Promise(() => {}));
    const pending = page({ mv: 'selection' });
    await flush();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(find(await pending, 'ExternalWatch')!.props.initialActivation).toBeNull();
    expect(reads.events).toHaveBeenCalledTimes(1);
  });
});

describe('optional server slots', () => {
  it('uses the oldest underlying read time and never stamps cached data as fresh', async () => {
    reads.highlights.mockResolvedValue({ fetchedAtMs: 2000 });
    const monitor = { fetchedAtMs: 1000, durationSeconds: 60, bucketSeconds: 60, buckets: [], viewerSamples: [], hasViewerSeries: false };
    expect((await ChatHighlights({ ...panelProps, monitor }))!.props.seedFetchedAtMs).toBe(1000);
    reads.highlights.mockResolvedValue({});
    expect((await ChatHighlights({ ...panelProps, monitor }))!.props.seedFetchedAtMs).toBeUndefined();
  });
  it('starts highlights while the existing monitor promise is pending and does not requery it', async () => {
    const monitor = deferred<null>();
    const pending = ChatHighlights({ ...panelProps, monitor: monitor.promise });
    await flush();
    expect(reads.highlights).toHaveBeenCalledTimes(1);
    expect(reads.monitor).not.toHaveBeenCalled();
    monitor.resolve(null);
    expect((await pending)!.props.monitor).toBeNull();
  });

  it('preserves an already resolved monitor and the no-query Twitch shortcut', async () => {
    const monitor = { durationSeconds: 60, bucketSeconds: 60, buckets: [], viewerSamples: [], hasViewerSeries: false };
    expect((await ChatHighlights({ ...panelProps, monitor }))!.props.monitor).toBe(monitor);
    reads.highlights.mockClear();
    expect(await ChatHighlights({ ...panelProps, platform: 'twitch', monitor: null })).toBeNull();
    expect(reads.highlights).not.toHaveBeenCalled();
  });

  it('uses a disabled loading trigger and resolves to the existing notes component', async () => {
    const initialNotes = Promise.resolve([{ id: 'note', body: 'private', positionSeconds: 1, createdAt: start.toISOString() }]);
    const result = DeferredNotes({ streamId: 'stream', platform: 'youtube', streamStatus: 'live', signedIn: true, initialNotes, redirectTo: '/watch/youtube/video', label: 'Notes', loadingLabel: 'Loading' });
    const children = result.props.children;
    const suspense = children[1];
    expect(suspense.props.fallback.props.disabled).toBe(true);
    expect(suspense.props.fallback.props['aria-busy']).toBe('true');
    const resolved = await suspense.props.children.type(suspense.props.children.props);
    expect(resolved.type).toBe('NotesPanel');
    expect(resolved.props.initialNotes).toEqual(await initialNotes);
  });

  it('does not serialize notes when the separate session slot degraded', async () => {
    const result = DeferredNotes({ streamId: 'stream', platform: 'youtube', streamStatus: 'live', signedIn: false, initialNotes: Promise.resolve([{ id: 'note', body: 'private', positionSeconds: null, createdAt: start.toISOString() }]), redirectTo: '/watch/youtube/video', label: 'Notes', loadingLabel: 'Loading' });
    const child = result.props.children[1].props.children;
    expect((await child.type(child.props)).props.initialNotes).toEqual([]);
  });
});


describe('required watch lookup budget', () => {
  const metadata = () => generateMetadata({
    params: Promise.resolve({ locale: 'en', platform: 'youtube', videoId: 'video' }),
    searchParams: Promise.resolve({}),
  });

  it.each(['page', 'metadata'])('bounds a hung roster lookup in %s without starting fallbacks', async (entry) => {
    reads.stream.mockReturnValue(new Promise(() => {}));
    const pending = (entry === 'page' ? page() : metadata()).catch((error) => error);
    await vi.advanceTimersByTimeAsync(REQUIRED_READ_DEADLINE_MS);
    expect(await pending).toBeInstanceOf(WatchReadTimeoutError);
    expect(reads.stream).toHaveBeenCalledTimes(1);
    expect(reads.external).not.toHaveBeenCalled();
    expect(reads.clip).not.toHaveBeenCalled();
    expect(reads.session).not.toHaveBeenCalled();
  });

  it.each(['page', 'metadata'])('bounds a hung external lookup in %s without treating it as absent', async (entry) => {
    reads.stream.mockResolvedValue(null);
    reads.external.mockReturnValue(new Promise(() => {}));
    const pending = (entry === 'page' ? page() : metadata()).catch((error) => error);
    await vi.advanceTimersByTimeAsync(REQUIRED_READ_DEADLINE_MS);
    expect(await pending).toBeInstanceOf(WatchReadTimeoutError);
    expect(reads.external).toHaveBeenCalledTimes(1);
    expect(reads.clip).not.toHaveBeenCalled();
  });

  it('bounds the clip fallback and never converts a timeout into notFound', async () => {
    reads.stream.mockResolvedValue(null);
    reads.clip.mockReturnValue(new Promise(() => {}));
    const pending = page().catch((error) => error);
    await vi.advanceTimersByTimeAsync(REQUIRED_READ_DEADLINE_MS);
    expect(await pending).toBeInstanceOf(WatchReadTimeoutError);
    expect(reads.clip).toHaveBeenCalledTimes(1);
  });

  it('propagates a real read rejection without starting fallback queries', async () => {
    const error = new Error('CONNECT_TIMEOUT');
    reads.stream.mockRejectedValue(error);
    await expect(page()).rejects.toBe(error);
    expect(reads.external).not.toHaveBeenCalled();
    expect(reads.clip).not.toHaveBeenCalled();
  });

  it('retains confirmed missing-row behavior and skips clip lookup for Twitch', async () => {
    reads.stream.mockResolvedValue(null);
    await expect(page()).rejects.toThrow('not found');
    expect(reads.clip).toHaveBeenCalledTimes(1);
    reads.clip.mockClear();
    await expect(page({}, 'twitch')).rejects.toThrow('not found');
    expect(reads.clip).not.toHaveBeenCalled();
    await expect(metadata()).resolves.toEqual({});
    expect(reads.clip).toHaveBeenCalledOnce(); // YouTube metadata now checks the clip fallback.
  });

  it('uses clip identity for title and social metadata after roster/external misses', async () => {
    reads.stream.mockResolvedValue(null);
    reads.clip.mockResolvedValue({ title: 'An older clip', clipChannel: { displayName: 'Clipper' } });
    const result = await metadata();
    expect(result.title).toBe('An older clip · Clipper');
    expect(result.openGraph).toMatchObject({ title: 'An older clip - Test', description: 'Clipper' });
    expect(result.twitter).toMatchObject({ title: 'An older clip - Test', card: 'summary_large_image' });
    expect(reads.clip).toHaveBeenCalledOnce();
  });

  it('retains roster and external metadata on healthy reads', async () => {
    expect((await metadata()).title).toBe('A live stream · Channel');
    reads.stream.mockResolvedValue(null);
    reads.external.mockResolvedValue({ title: 'Guest stream', external: { displayName: 'Guest' } });
    const result = await metadata();
    expect(result.title).toBe('Guest stream · Guest');
    expect(result.robots).toEqual({ index: false, follow: true });
  });

  it('finishes the slow three-lookup clip path and hung optional aside below maxDuration', async () => {
    const clip: ClipWatchData = {
      id: 'clip', platform: 'youtube', platformVideoId: 'video', title: 'Clip', thumbnailUrl: null,
      clipChannel: { id: 'clipper', displayName: 'Clipper', platformChannelId: 'clipper', avatarUrl: null },
      source: { streamId: 'source', platform: 'youtube', platformVideoId: 'source-video', title: 'Source' },
      talents: [], publishedAt: null, description: null, durationSeconds: null, isShort: false, licenseNumber: null,
    };
    const slow = (value: unknown) => new Promise((resolve) => setTimeout(() => resolve(value), REQUIRED_READ_DEADLINE_MS - 1));
    reads.stream.mockImplementation(() => slow(null));
    reads.external.mockImplementation(() => slow(null));
    reads.clip.mockImplementation(() => slow(clip));
    reads.source.mockReturnValue(new Promise(() => {}));
    reads.siblings.mockReturnValue(new Promise(() => {}));
    const { ClipWatch } = await vi.importActual<typeof import('./_clip-watch')>('./_clip-watch');
    const pending = page().then((result) => ClipWatch(find(result, 'ClipWatch')!.props as unknown as Parameters<typeof ClipWatch>[0]));
    await vi.advanceTimersByTimeAsync(3 * (REQUIRED_READ_DEADLINE_MS - 1) + 10_000);
    expect(find(await pending, 'PlayerSurface')).toBeDefined();
    expect(3 * REQUIRED_READ_DEADLINE_MS + 10_000).toBeLessThan(maxDuration * 1_000);
    for (const read of [reads.stream, reads.external, reads.clip, reads.source, reads.siblings]) {
      expect(read).toHaveBeenCalledTimes(1);
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('contains clip aside rejections and does no aside reads without a source', async () => {
    const { ClipWatch } = await vi.importActual<typeof import('./_clip-watch')>('./_clip-watch');
    const clip: ClipWatchData = {
      id: 'clip', platform: 'youtube', platformVideoId: 'video', title: 'Clip', thumbnailUrl: null,
      clipChannel: { id: 'clipper', displayName: 'Clipper', platformChannelId: 'clipper', avatarUrl: null },
      source: { streamId: 'source', platform: 'youtube', platformVideoId: 'source-video', title: 'Source' },
      talents: [], publishedAt: null, description: null, durationSeconds: null, isShort: false, licenseNumber: null,
    };
    reads.source.mockRejectedValue(new Error('source unavailable'));
    reads.siblings.mockRejectedValue(new Error('siblings unavailable'));
    expect(find(await ClipWatch({ data: clip, locale: 'en' }), 'PlayerSurface')).toBeDefined();
    reads.source.mockClear(); reads.siblings.mockClear();
    expect(find(await ClipWatch({ data: { ...clip, source: null }, locale: 'en' }), 'PlayerSurface')).toBeDefined();
    expect(reads.source).not.toHaveBeenCalled();
    expect(reads.siblings).not.toHaveBeenCalled();
  });
});


describe('watch route locale', () => {
  // An explicit route must win over a conflicting cookie/profile. The campaign
  // E2E also clicks the link; these isolated tests exercise all server branches
  // without a hosted database or third-party player being available.
  it.each([
    ['en', ['Live from this channel', 'Upcoming', 'Recent streams']],
    ['ja', ['同じチャンネルの配信中', 'まもなく配信', '最近の配信']],
    ['zh-Hant', ['同頻道直播中', '即將開播', '近期直播']],
    ['zh-Hans', ['同频道直播中', '即将开播', '近期直播']],
  ])('renders %s headings and passes the route locale to Watch children', async (locale, headings) => {
    const conflictingLocale = locale === 'ja' ? 'en' : 'ja';
    reads.cookies.mockResolvedValue({ get: () => ({ value: conflictingLocale }) });
    reads.session.mockResolvedValue({ profile: { id: 'viewer', uiLanguage: conflictingLocale } });
    for (const platform of ['youtube', 'twitch']) {
      reads.stream.mockResolvedValue({ ...row, platform });
      const result = await page({}, platform, locale as string);
      // Empty live/scheduled related sections hide their headings inside
      // RelatedFromChannel; only Recent streams stays mounted unconditionally.
      expect(findAll(result, 'h2').map((heading) => renderToStaticMarkup(heading)))
        .toEqual([`<h2>${(headings as string[])[2]}</h2>`]);
      const relatedConditional = findAllByName(result, 'RelatedFromChannel').filter((el) => el.props.hideWhenEmpty === true);
      expect(relatedConditional.map((el) => el.props.title)).toEqual((headings as string[]).slice(0, 2));
      for (const el of relatedConditional) {
        const rendered = await (el.type as (props: Record<string, unknown>) => Promise<ReactNode>)(el.props);
        expect(rendered).toBeNull();
      }
      for (const type of [MobileWatchLayout, ChatHighlights, 'EventParticipationRow', 'WatchClips']) {
        expect(find(result, type)!.props.locale).toBe(locale);
      }
      const panels = findAll(result, MobileWatchPanel);
      expect(panels).toHaveLength(4);
      expect(panels.every((panel) => panel.props.locale === locale)).toBe(true);
      if (platform === 'twitch') expect(find(result, 'CollaboratorsRow')!.props.locale).toBe(locale);
    }
    expect(reads.cookies).not.toHaveBeenCalled();
    expect(reads.headers).not.toHaveBeenCalled();
  });

  it.each(['external', 'clip'])('keeps /en with a Japanese cookie for the %s fallback', async (kind) => {
    reads.stream.mockResolvedValue(null);
    if (kind === 'external') reads.external.mockResolvedValue({ id: 'external', status: 'live' });
    else reads.clip.mockResolvedValue({ id: 'clip' });
    const result = await page();
    expect(find(result, kind === 'external' ? 'ExternalWatch' : 'ClipWatch')!.props.locale).toBe('en');
    expect(reads.cookies).not.toHaveBeenCalled();
    expect(reads.headers).not.toHaveBeenCalled();
  });
});
