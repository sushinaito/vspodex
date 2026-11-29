import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import MusicPage, { generateMetadata } from './page';
import { translate } from '@/lib/i18n';
import type { MusicTrackRow } from '@/lib/music/queries';

const reads = vi.hoisted(() => ({ session: vi.fn(), catalog: vi.fn(), preference: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ getSession: reads.session }));
vi.mock('@/lib/music/queries', () => ({ listMusicTracksForPicker: reads.catalog, getUserMusicPreference: reads.preference }));
vi.mock('@/lib/i18n-server', () => ({ tFor: () => (key: string) => key }));
vi.mock('@/components/console/page-shell', () => ({ ConsolePageShell: 'ConsolePageShell' }));
vi.mock('./_music-picker-client', () => ({ MusicPickerClient: 'MusicPickerClient' }));
vi.mock('@/lib/site-meta', () => ({
  SITE_NAME: 'Test',
  getEntryOpenGraph: (_locale: string, opts: Record<string, unknown>) => opts,
  getRouteAlternates: (_path: string, locale: string) => ({ canonical: `/${locale}/music` }),
  getSocialImagePath: (locale: string) => `/brand/og-${locale}.png`,
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => { resolve = yes; });
  return { promise, resolve };
}
async function flush() { for (let i = 0; i < 20; i++) await Promise.resolve(); }
function picker(node: ReactNode): ReactElement<{ tracks: MusicTrackRow[]; localOnly: boolean; canSavePlaylists: boolean }> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) { const found = picker(child); if (found) return found; }
  } else if (isValidElement<Record<string, unknown>>(node)) {
    if (node.type === 'MusicPickerClient') return node as ReturnType<typeof picker>;
    return picker(node.props.children as ReactNode);
  }
}
const preference = { performanceId: null, autoplayEnabled: false, volume: 60, resumePositionSeconds: 0, track: null };
beforeEach(() => {
  vi.clearAllMocks();
  reads.session.mockResolvedValue({ profile: { id: 'viewer' } });
  reads.catalog.mockResolvedValue([]);
  reads.preference.mockResolvedValue(preference);
});

describe('music page critical path', () => {
  it('takes Japanese metadata from the URL without reading a viewer session', async () => {
    const metadata = await generateMetadata({ params: Promise.resolve({ locale: 'ja' }) });
    expect(metadata.title).toBe(translate('ja', 'nav.music'));
    expect(metadata.description).toBe(translate('ja', 'music.pageMetaDescription'));
    expect(reads.session).not.toHaveBeenCalled();
  });

  it('starts both authenticated reads without waiting for catalog or locale to finish', async () => {
    const catalog = deferred<never[]>();
    const locale = deferred<{ locale: string }>();
    reads.catalog.mockReturnValue(catalog.promise);
    const pending = MusicPage({ params: locale.promise });
    await flush();
    expect(reads.catalog).toHaveBeenCalledWith('viewer');
    expect(reads.preference).toHaveBeenCalledWith('viewer');
    expect(reads.catalog).toHaveBeenCalledTimes(1);
    expect(reads.preference).toHaveBeenCalledTimes(1);
    catalog.resolve([]); locale.resolve({ locale: 'en' });
    expect(picker(await pending)!.props.localOnly).toBe(false);
  });

  it('does no preference query for anonymous visitors', async () => {
    reads.session.mockResolvedValue(null);
    const props = picker(await MusicPage({ params: Promise.resolve({ locale: 'en' }) }))!.props;
    expect(reads.preference).not.toHaveBeenCalled();
    expect(reads.catalog).toHaveBeenCalledTimes(1);
    expect(props.localOnly).toBe(true);
    expect(props.canSavePlaylists).toBe(false);
  });

  it('preserves every supplied track and private favorite flag', async () => {
    const rows = [{ id: 'track', platform: 'youtube', platformVideoId: 'video', title: '曲', thumbnailUrl: null, durationSeconds: null, isFavoriteChannel: true, channel: { id: 'channel', slug: 'channel', displayName: 'Channel', avatarUrl: null, accentColor: null, country: 'JP' } }];
    reads.catalog.mockResolvedValue(rows);
    expect(picker(await MusicPage({ params: Promise.resolve({ locale: 'en' }) }))!.props.tracks).toEqual(rows);
  });

  it('does not retry failed reads or turn an outage into an empty catalog', async () => {
    reads.catalog.mockRejectedValue(new Error('unavailable'));
    await expect(MusicPage({ params: Promise.resolve({ locale: 'en' }) })).rejects.toThrow('unavailable');
    expect(reads.catalog).toHaveBeenCalledTimes(1);
    expect(reads.preference).toHaveBeenCalledTimes(1);
  });
});
