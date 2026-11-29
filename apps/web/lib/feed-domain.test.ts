import { afterEach, expect, it, vi } from 'vitest';

const queries = vi.hoisted(() => {
  const stream = {
    platform: 'youtube', platformVideoId: 'existing-video', title: 'Scheduled stream',
    status: 'scheduled', actualStartAt: null, scheduledStartAt: new Date('2026-09-11T12:00:00Z'),
    channel: { displayName: 'Channel' },
  };
  return {
    listSyndicationStreams: vi.fn(async () => [stream]),
    getChannelBySlug: vi.fn(async () => ({ id: 'channel-id', displayName: 'Channel' })),
    listChannelUpcomingStreamsForCalendar: vi.fn(async () => [stream]),
  };
});
const localeSpy = vi.hoisted(() => vi.fn(async () => 'en'));
vi.mock('@/lib/streams/queries', () => queries);
vi.mock('@/lib/i18n-server', () => ({ getRequestLocale: localeSpy }));

import { GET as feed } from '../app/feed.xml/route';
import { GET as calendar } from '../app/[locale]/channel/[slug]/schedule.ics/route';

afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

it('moves feed links without duplicating existing subscription identities or widening reads', async () => {
  vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://www.vspodex.app');
  const xml = await (await feed()).text();
  const ics = await (await calendar(new Request('https://www.vspodex.app/channel/channel/schedule.ics'), {
    params: Promise.resolve({ slug: 'channel' }),
  })).text();
  expect(xml).toContain('<link>https://www.vspodex.app/watch/youtube/existing-video</link>');
  expect(xml).toContain('<guid isPermaLink="true">https://tsubaki-sable.vercel.app/watch/youtube/existing-video</guid>');
  expect(ics).toContain('UID:existing-video@tsubaki-sable.vercel.app');
  expect(ics).toContain('URL:https://www.vspodex.app/watch/youtube/existing-video');
  expect(localeSpy).toHaveBeenCalledWith(null);
  expect(queries.listSyndicationStreams).toHaveBeenCalledOnce();
  expect(queries.listSyndicationStreams).toHaveBeenCalledWith(50);
  expect(queries.listChannelUpcomingStreamsForCalendar).toHaveBeenCalledOnce();
  expect(queries.listChannelUpcomingStreamsForCalendar).toHaveBeenCalledWith('channel-id', 50);
});
