// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as client from './client';
import { useUsageExposure } from './exposure';
import { installUsageLocks } from './test-support';
import { TrackCard } from '@/components/music/track-card';
import { I18nProvider } from '@/components/i18n-provider';
import type { MusicTrackRow } from '@/lib/music/queries';
vi.mock('@/components/hoverable-link', () => ({
  HoverableLink: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));
vi.mock('@/lib/actions/listening', () => ({ recordPlayAction: vi.fn() }));
let root: Root;
let element: HTMLDivElement;
let stop: (() => void) | undefined;
const fetcher = vi.fn();
function Controls({ eligible = true }: { eligible?: boolean }) {
  useUsageExposure('notes', eligible);
  useUsageExposure('favorites', eligible);
  return <button>Eligible controls</button>;
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-24T14:59:30Z'));
  localStorage.clear();
  installUsageLocks();
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: 'visible',
  });
  Object.defineProperty(navigator, 'doNotTrack', {
    configurable: true,
    value: '0',
  });
  Object.defineProperty(navigator, 'globalPrivacyControl', {
    configurable: true,
    value: false,
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  fetcher.mockReset().mockResolvedValue({ ok: true });
  vi.stubGlobal('fetch', fetcher);
  element = document.createElement('div');
  document.body.append(element);
  root = createRoot(element);
});
afterEach(async () => {
  await act(async () => {
    root.unmount();
    stop?.();
  });
  element.remove();
  stop = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it('renews still-mounted eligible non-users at startup, midnight, opt-in and account changes', async () => {
  await act(async () => {
    root.render(<Controls />);
  });
  expect(fetcher).not.toHaveBeenCalled();
  await act(async () => {
    stop = client.startUsageCollection('a');
    await vi.advanceTimersByTimeAsync(0);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
  });
  expect(JSON.parse(fetcher.mock.calls[0]![1].body).flags).toMatchObject({
    exposed: 18,
    succeeded: 0,
    engaged: false,
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_001);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
  });
  expect(JSON.parse(fetcher.mock.calls[1]![1].body)).toMatchObject({
    day: '2026-09-25',
    flags: { exposed: 18, succeeded: 0 },
  });
  await act(async () => {
    localStorage.setItem(client.USAGE_OPTOUT_KEY, '1');
    localStorage.removeItem(client.USAGE_STORAGE_KEY);
    window.dispatchEvent(new Event(client.USAGE_PREFERENCE_EVENT));
  });
  await act(async () => {
    localStorage.removeItem(client.USAGE_OPTOUT_KEY);
    window.dispatchEvent(new Event(client.USAGE_PREFERENCE_EVENT));
    await vi.advanceTimersByTimeAsync(0);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(120_000);
  });
  expect(JSON.parse(fetcher.mock.calls[2]![1].body).flags.exposed).toBe(18);
  await act(async () => {
    stop?.();
    stop = client.startUsageCollection('b');
    await vi.advanceTimersByTimeAsync(0);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(120_000);
  });
  expect(JSON.parse(fetcher.mock.calls[3]![1].body)).toMatchObject({
    account: 'b',
    flags: { exposed: 18, succeeded: 0 },
  });
});
it('does not count ineligible or hidden controls as an opportunity', async () => {
  Object.defineProperty(document, 'visibilityState', { value: 'hidden' });
  await act(async () => {
    stop = client.startUsageCollection('a');
    root.render(<Controls />);
    await vi.advanceTimersByTimeAsync(0);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(20_000);
  });
  expect(fetcher).not.toHaveBeenCalled();
  await act(async () => {
    root.render(<Controls eligible={false} />);
  });
  await act(async () => {
    Object.defineProperty(document, 'visibilityState', { value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(20_000);
  });
  expect(fetcher).not.toHaveBeenCalled();
});
it('counts a rendered playable music card before any track enters the transport', async () => {
  const track = {
    id: 'song',
    title: 'Song',
    thumbnailUrl: null,
    durationSeconds: 120,
    channel: { slug: 'artist', displayName: 'Artist', avatarUrl: null },
  } as MusicTrackRow;
  await act(async () => {
    stop = client.startUsageCollection(null);
    root.render(
      <I18nProvider locale="en">
        <TrackCard
          track={track}
          isSelected={false}
          isPlaying={false}
          busy={false}
          canSavePlaylists={false}
          onPlay={() => {}}
          onAdd={() => {}}
        />
      </I18nProvider>,
    );
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(element.querySelector('.ts-music-card__thumb')).not.toBeNull();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
  });
  expect(JSON.parse(fetcher.mock.calls[0]![1].body).flags).toMatchObject({
    exposed: 4,
    attempted: 0,
    succeeded: 0,
    engaged: false,
  });
});
