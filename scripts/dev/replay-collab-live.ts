/**
 * Browser replay for the Sep 12 Hal/Uruka discovery failure. Uses a disposable
 * local database and fixture YouTube responses through the REAL adapter.
 * No platform requests or model calls. The known public video IDs allow the
 * browser to verify player routing separately from simulated API availability.
 *
 * TSUBAKI_LOCAL_DATABASE_URL=postgresql://postgres@127.0.0.1:55439/tsukimi_collab_test \
 * pnpm --filter worker exec tsx ../../scripts/dev/replay-collab-live.ts seed|discover
 */
import assert from 'node:assert/strict';
import { sql } from '../../packages/db/src/index';
import { YouTubeAdapter, youtubeAdapter } from '../../packages/platform/src/index';
import { db, closeDb } from '../../apps/worker/src/lib/db';
import { refreshExternalStreamsForLiveHosts } from '../../apps/worker/src/lib/refresh-external-streams';

const url = new URL(process.env.TSUBAKI_LOCAL_DATABASE_URL ?? '');
if (!['postgres:', 'postgresql:'].includes(url.protocol)
  || !['127.0.0.1', 'localhost'].includes(url.hostname)
  || url.pathname !== '/tsukimi_collab_test' || url.search || url.hash) {
  throw new Error('Replay requires a loopback tsukimi_collab_test database without URL parameters.');
}
process.env.DATABASE_URL = url.toString();
const mode = process.argv[2];
if (!['seed', 'discover'].includes(mode ?? '')) throw new Error('Use seed or discover.');

const host = 'ed0b2504-baac-4ddb-bc55-f982344ed23c';
const channel = '00000000-0000-4000-8000-000000000012';
const hal = '69c40669-5d59-48fb-a60c-04de13dc6088';
const uruka = '7268955d-a7c1-43d9-a7fb-340a18f10f95';
const accounts = [
  { id: hal, channelId: 'UChLfthKoUV502J7gU9STArg', name: 'Shibuya HAL', video: 'DdfMXnOv8A4', title: '【APEX LEGENDS】マスター近づいてきたぞ～う w/ うるか 猫汰つな' },
  { id: uruka, channelId: 'UChrTMfNcD1eN2ENGWBD7lUQ', name: 'uruka', video: 'dnAda9KC-c4', title: '【apex】マスターへapexランク/渋ハル ねこたつ【うるか】' },
];

async function main() {
  const database = db();
  if (mode === 'seed') {
    await database.execute(sql`
      INSERT INTO channel (id,slug,display_name,primary_platform,review_status,is_active)
      VALUES (${channel}::uuid,'collab-replay-tsuna','猫汰つな / Replay','youtube','approved',true)
      ON CONFLICT (id) DO NOTHING
    `);
    await database.execute(sql`
      INSERT INTO stream (id,channel_id,platform,platform_video_id,title,status,actual_start_at,thumbnail_url)
      VALUES (${host}::uuid,${channel}::uuid,'youtube','W83tVBSOA4s',
        '【APEX】今日もやりますよ～ w/渋ハル、うるーか — local replay','live',now()-interval '1 hour',
        'https://i.ytimg.com/vi/W83tVBSOA4s/hqdefault.jpg')
      ON CONFLICT (id) DO NOTHING
    `);
    for (const guest of accounts) {
      await database.execute(sql`
        INSERT INTO external_streamer (id,raw_name,display_name,platform,platform_channel_id,channel_url,review_status)
        VALUES (${guest.id}::uuid,${guest.name},${guest.name},'youtube',${guest.channelId},
          ${`https://www.youtube.com/channel/${guest.channelId}`},'approved')
        ON CONFLICT (id) DO NOTHING
      `);
      await database.execute(sql`
        INSERT INTO stream_collaborator (stream_id,raw_name,external_streamer_id,confidence,review_status,source)
        SELECT ${host}::uuid,${guest.name},${guest.id}::uuid,1,'approved','manual:grok-review'
        WHERE NOT EXISTS (SELECT 1 FROM stream_collaborator WHERE stream_id=${host}::uuid AND external_streamer_id=${guest.id}::uuid)
      `);
    }
    // Only this fixture's two live rows are reset, only in the dedicated local DB.
    await database.execute(sql`DELETE FROM external_stream WHERE detected_via_stream_id=${host}::uuid
      AND platform='youtube' AND platform_video_id IN ('DdfMXnOv8A4','dnAda9KC-c4')`);
    await database.execute(sql`
      INSERT INTO external_stream (external_streamer_id,platform,platform_video_id,title,status,
        scheduled_start_at,expires_at,last_polled_at,detected_via_stream_id)
      VALUES (${hal}::uuid,'youtube','TKUs150yR0M','【新衣装】Future costume reveal','scheduled',
        now()+interval '4 hours',now()+interval '40 hours',now()-interval '21 minutes',${host}::uuid)
      ON CONFLICT (platform,platform_video_id) DO UPDATE SET scheduled_start_at=EXCLUDED.scheduled_start_at,
        last_polled_at=EXCLUDED.last_polled_at,expires_at=EXCLUDED.expires_at
    `);
    console.log('Seeded confirmed chips: Hal has a future waiting room; Uruka has no temp page.');
    console.log('Browser path: /watch/youtube/W83tVBSOA4s');
    return;
  }

  const requests: string[] = [];
  let units = 0;
  const adapter = new YouTubeAdapter({
    apiKeys: ['local-fixture-only'],
    onQuotaSpent: (cost) => { units += cost; },
    fetch: async (input) => {
      const request = new URL(String(input));
      assert.equal(request.origin, 'https://www.googleapis.com');
      requests.push(request.pathname);
      const ids = (request.searchParams.get('id') ?? '').split(',');
      let items: unknown[];
      if (request.pathname.endsWith('/channels')) {
        const guest = accounts.find((account) => ids.includes(account.channelId));
        assert.ok(guest);
        items = [{ id: guest.channelId, snippet: { title: guest.name },
          contentDetails: { relatedPlaylists: { uploads: `uploads-${guest.id}` } } }];
      } else if (request.pathname.endsWith('/playlistItems')) {
        const guest = accounts.find((account) => `uploads-${account.id}` === request.searchParams.get('playlistId'));
        assert.ok(guest);
        assert.equal(request.searchParams.get('maxResults'), '10');
        items = [guest.video, ...(guest.id === hal ? ['TKUs150yR0M'] : [])]
          .map((videoId) => ({ contentDetails: { videoId } }));
      } else if (request.pathname.endsWith('/videos')) {
        items = ids.map((id) => {
          const guest = accounts.find((account) => account.video === id);
          if (guest) return { id, snippet: { title: guest.title, channelId: guest.channelId,
            thumbnails: { high: { url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg` } } },
            liveStreamingDetails: { actualStartTime: new Date(Date.now()-5*60_000).toISOString(), concurrentViewers: '1234' } };
          assert.equal(id, 'TKUs150yR0M');
          return { id, snippet: { title: 'Future costume reveal' },
            liveStreamingDetails: { scheduledStartTime: new Date(Date.now()+4*3600_000).toISOString() } };
        });
      } else throw new Error(`Unexpected fixture request: ${request.pathname}`);
      return Response.json({ items });
    },
  });
  youtubeAdapter.fetchChannelSnapshot = adapter.fetchChannelSnapshot.bind(adapter);
  const result = await refreshExternalStreamsForLiveHosts(database);
  assert.equal(result.refreshed, 2);
  assert.equal(requests.length, 6);
  assert.equal(units, 6);
  const rows = await database.execute(sql`SELECT platform_video_id,status FROM external_stream
    WHERE external_streamer_id IN (${hal}::uuid,${uruka}::uuid) ORDER BY platform_video_id`);
  assert.deepEqual(Array.from(rows), [
    { platform_video_id: 'DdfMXnOv8A4', status: 'live' },
    { platform_video_id: 'TKUs150yR0M', status: 'scheduled' },
    { platform_video_id: 'dnAda9KC-c4', status: 'live' },
  ]);
  const again = await refreshExternalStreamsForLiveHosts(database);
  assert.equal(again.attempted, 0);
  assert.equal(requests.length, 6);
  console.log(JSON.stringify({ result, fixtureRequests: requests, fixtureUnits: units, repeatedAttempts: again.attempted, rows }, null, 2));
}

main().finally(closeDb).catch((error) => { console.error(error); process.exitCode=1; });
