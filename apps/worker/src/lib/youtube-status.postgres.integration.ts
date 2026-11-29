import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
const holder = vi.hoisted(() => ({ client: undefined as unknown }));
vi.mock('./db', () => ({ db: () => holder.client }));
vi.mock('./revalidate', () => ({ pushRevalidate: vi.fn() }));
vi.mock('./log', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
import { admissionClock } from '@tsukimi/platform';
import { pushRevalidate } from './revalidate';
import { log } from './log';
import { runYouTubeStatusFrame, youtubeStatusHealth } from './youtube-status';

// End to end through the production observer dependencies: SQL frame claim,
// the real videos.list parser and apply_youtube_status (0097 + 0107) on real
// PostgreSQL. Only YouTube's HTTP response and the clocks are controlled. The
// rows replay 2026-09-30: Juno's ended broadcast set to unlisted stayed live.
const url = process.env.TSUKIMI_TEST_DATABASE_URL;
if (!url || !['127.0.0.1','localhost'].includes(new URL(url).hostname)
  || new URL(url).pathname !== '/tsukimi_pr_test') throw Error('Disposable PostgreSQL required');
const ns = `yt_${randomUUID().replaceAll('-','')}`;
const pg = postgres(url, { max: 2, prepare: false, max_pipeline: 0, onnotice: () => {},
  connection: { search_path: ns + ',public' } });
holder.client = drizzle(pg);

const owner = 'UC' + 'j'.repeat(22);
const at = Date.parse('2026-09-30T08:50:00Z'); // a fallback (five-minute) frame
const video = {
  unlistedEnded: '0WpgGp7UpW8', // live on the site; ended 08:47:04 and set to unlisted
  privateLive: 'PrivLive001',   // live on the site; privated, so no longer returned
  waitingRoom: 'igyxYb2eVHU',   // scheduled unlisted waiting room: must stay untouched
  privateScheduled: 'gLZk78lDTig', // scheduled and privated: moderation, as before
  goesLive: 'PubStart001',      // an ordinary public start in the same batches
};
const status = (privacyStatus: string) => ({ privacyStatus, embeddable: true, uploadStatus: 'processed' });
const provider = vi.fn(async (input: string | URL | Request) => {
  const ids = new URL(String(input)).searchParams.get('id')!.split(',');
  const items = ids.flatMap(id => {
    const base = { id, snippet: { channelId: owner } };
    if (id === video.unlistedEnded) return [{ ...base, status: status('unlisted'), liveStreamingDetails: {
      actualStartTime: '2026-09-30T05:30:00Z', actualEndTime: '2026-09-30T08:47:04Z' } }];
    if (id === video.waitingRoom) return [{ ...base, status: status('unlisted'), liveStreamingDetails: {} }];
    if (id === video.goesLive) return [{ ...base, status: status('public'),
      liveStreamingDetails: { actualStartTime: '2026-09-30T08:49:00Z' } }];
    return []; // private or deleted: an API key is not told the video exists
  });
  return Response.json({ items });
});

let mono = 0;
async function frame(k: number) {
  const t = at + k * 300_000;
  mono = k * 300_000;
  vi.setSystemTime(t);
  await pg.unsafe(`UPDATE ${ns}.test_clock SET t=$1::timestamptz`, [new Date(t).toISOString()]);
  const f = t / 30_000;
  return runYouTubeStatusFrame({ frame: f, dispatchAt: mono, expiresAt: mono + 9_000 }, 'test-key123',
    new AbortController().signal);
}
const rows = async () => Object.fromEntries((await pg.unsafe(`SELECT platform_video_id,status,youtube_evidence,
    to_char(actual_start_at AT TIME ZONE 'UTC','HH24:MI:SS') AS start,to_char(actual_end_at AT TIME ZONE 'UTC','HH24:MI:SS') AS end,
    concurrent_viewers AS viewers,is_hidden AS hidden,hidden_reason AS reason FROM ${ns}.stream`))
  .map(({ platform_video_id, ...row }) => [platform_video_id, { ...row }]));

beforeAll(async () => {
  const { createYouTubeTestFixture } = await import(new URL(
    '../../../../packages/db/src/youtube-test-fixture.ts', import.meta.url,
  ).href);
  await createYouTubeTestFixture(pg, ns, new Date(at).toISOString());
  const channel = randomUUID();
  await pg.unsafe(`UPDATE ${ns}.youtube_status_control SET mode='fallback',strict_since='2026-09-25',generation=9;
    INSERT INTO ${ns}.channel VALUES('${channel}',true,'approved');
    INSERT INTO ${ns}.channel_platform_link VALUES('${channel}','youtube','${owner}');
    INSERT INTO ${ns}.stream(channel_id,platform,platform_video_id,status,youtube_evidence,actual_start_at,concurrent_viewers,scheduled_start_at)
    VALUES('${channel}','youtube','${video.unlistedEnded}','live',1,'2026-09-30T05:30:00Z',219,NULL),
      ('${channel}','youtube','${video.privateLive}','live',1,'2026-09-30T07:00:00Z',88,NULL),
      ('${channel}','youtube','${video.waitingRoom}','scheduled',0,NULL,NULL,'2026-10-01T05:00:00Z'),
      ('${channel}','youtube','${video.privateScheduled}','scheduled',0,NULL,NULL,'2026-09-30T08:00:00Z'),
      ('${channel}','youtube','${video.goesLive}','scheduled',0,NULL,NULL,'2026-09-30T08:45:00Z')`);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.stubGlobal('fetch', provider);
  vi.spyOn(admissionClock, 'monotonic').mockImplementation(() => mono);
});
afterAll(async () => {
  vi.unstubAllGlobals(); vi.useRealTimers(); vi.restoreAllMocks();
  await pg.unsafe(`DROP SCHEMA ${ns} CASCADE`); await pg.end();
});

it('ends a withdrawn live broadcast without touching waiting rooms or spending extra quota', async () => {
  // Frame 0: the unlisted end is provider evidence and applies at once, beside
  // an ordinary public start. The private live row has only just gone missing.
  expect(await frame(0)).toMatchObject({ kind: 'work', complete: false });
  expect(await rows()).toMatchObject({
    [video.unlistedEnded]: { status: 'ended', youtube_evidence: 2, start: '05:30:00', end: '08:47:04',
      viewers: null, hidden: true, reason: 'upstream_gone' },
    [video.privateLive]: { status: 'live', viewers: 88, hidden: false },
    [video.goesLive]: { status: 'live', youtube_evidence: 1, hidden: false },
    [video.waitingRoom]: { status: 'scheduled', hidden: false, reason: null },
    [video.privateScheduled]: { status: 'scheduled', hidden: false, reason: null },
  });
  expect(log.info).toHaveBeenCalledWith('youtube-status: ending withdrawn videos',
    { videos: [video.unlistedEnded], reasons: ['ended'] });
  expect(pushRevalidate).toHaveBeenCalledWith(['streams', 'list-all-channels']);
  expect(youtubeStatusHealth()).toMatchObject({ mode: 'fallback', pendingApplications: 0, degraded: true });

  // Frames 1-2: the hidden row is no longer claimed; nothing else changes yet.
  for (const k of [1, 2]) await frame(k);
  expect(new URL(String(provider.mock.calls.at(-1)![0])).searchParams.get('id')!.split(','))
    .not.toContain(video.unlistedEnded);
  expect((await rows())[video.privateLive]).toMatchObject({ status: 'live', hidden: false });

  // Frame 3: fifteen continuous minutes missing ends the live row at its first
  // omission, keeping its start and evidence. Scheduled rows only settle.
  await frame(3);
  expect(await rows()).toMatchObject({
    [video.privateLive]: { status: 'ended', youtube_evidence: 1, start: '07:00:00', end: '08:50:00',
      viewers: null, hidden: true, reason: 'upstream_gone' },
    [video.waitingRoom]: { status: 'scheduled', hidden: false, reason: null },
    [video.privateScheduled]: { status: 'scheduled', hidden: false, reason: null },
  });
  expect(log.info).toHaveBeenCalledWith('youtube-status: ending withdrawn videos',
    { videos: [video.privateLive], reasons: ['absent'] });

  // Frame 4: only the remaining eligible rows are asked for; the settled
  // omissions keep readiness healthy, as before this change.
  await frame(4);
  expect(new URL(String(provider.mock.calls.at(-1)![0])).searchParams.get('id')!.split(',').sort())
    .toEqual([video.privateScheduled, video.goesLive, video.waitingRoom].sort());
  expect(youtubeStatusHealth()).toMatchObject({ degraded: false, alertable: false, failures: 1,
    settledOmissions: 2, pendingApplications: 0 });

  const byVideo = (a: { video: string }, b: { video: string }) => a.video < b.video ? -1 : 1;
  const history = await pg.unsafe(`SELECT s.platform_video_id AS video,h.from_status AS "from",h.to_status AS "to"
    FROM ${ns}.stream_status_history h JOIN ${ns}.stream s ON s.id=h.stream_id`);
  expect(history.map(r => ({ video: String(r.video), from: r.from, to: r.to })).sort(byVideo)).toEqual([
    { video: video.unlistedEnded, from: 'live', to: 'ended' },
    { video: video.goesLive, from: 'scheduled', to: 'live' },
    { video: video.privateLive, from: 'live', to: 'ended' },
  ].sort(byVideo));
  // Quota: one videos.list request per fallback frame, the same as before.
  expect(provider).toHaveBeenCalledTimes(5);
  expect((await pg.unsafe(`SELECT status FROM ${ns}.youtube_admission_day`)).map(r => r.status)).toEqual([5]);
  expect(await pg.unsafe(`SELECT kind FROM ${ns}.notification_outbox`)).toEqual([{ kind: 'live' }]);
});
