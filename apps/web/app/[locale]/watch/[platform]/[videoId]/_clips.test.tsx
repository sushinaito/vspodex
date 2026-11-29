import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClipCardRow } from '@/lib/clips/queries';
import { WatchClips } from './_clips';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getUserClipState: vi.fn(),
  listClipsForStream: vi.fn(),
}));

vi.mock('@/lib/auth/session', () => ({
  getSession: mocks.getSession,
}));

vi.mock('@/lib/clips/queries', () => ({
  getUserClipState: mocks.getUserClipState,
  listClipsForStream: mocks.listClipsForStream,
}));

vi.mock('./_clips-panel', () => ({
  WatchClipsPanel: () => null,
}));

function clip(overrides: Partial<ClipCardRow> = {}): ClipCardRow {
  return {
    id: 'clip-id',
    platformVideoId: 'clip-video',
    title: 'Chinese clip',
    thumbnailUrl: null,
    durationSeconds: 30,
    isShort: false,
    publishedAt: '2026-07-28T00:00:00.000Z',
    language: 'zh-Hant',
    clipChannel: {
      id: 'clip-channel',
      displayName: 'Clipper',
      avatarUrl: null,
      platformChannelId: 'UCclipper',
    },
    source: null,
    talents: [],
    ...overrides,
  };
}

describe('WatchClips', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSession.mockResolvedValue(null);
    mocks.listClipsForStream.mockResolvedValue([clip()]);
  });

  it('queries every language so the panel can filter in place', async () => {
    await WatchClips({ streamId: 'stream-id', locale: 'zh-Hant' });

    expect(mocks.listClipsForStream).toHaveBeenCalledWith('stream-id', { limit: 60 });
  });

  it('starts on the locale default when that language has clips', async () => {
    const rendered = await WatchClips({ streamId: 'stream-id', locale: 'zh-Hant' });

    expect(rendered).not.toBeNull();
    expect(rendered!.props.initialLanguage).toBe('zh');
  });

  it('widens to all languages when the locale default would show nothing', async () => {
    mocks.listClipsForStream.mockResolvedValue([clip({ language: 'ja' })]);

    const rendered = await WatchClips({ streamId: 'stream-id', locale: 'en' });

    expect(rendered!.props.initialLanguage).toBe('all');
  });

  it('renders nothing when the stream has no clips at all', async () => {
    mocks.listClipsForStream.mockResolvedValue([]);

    expect(await WatchClips({ streamId: 'stream-id', locale: 'ja' })).toBeNull();
  });
});
