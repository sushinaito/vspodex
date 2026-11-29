/** Local browser rehearsal only. Never reads app env files or uses production. */
import {
  createDb,
  sql,
  claimExternalLive,
  finishExternalLive,
} from '../../packages/db/src/index';
import type { PlatformStream } from '../../packages/platform/src/index';
const raw = process.env.TSUKIMI_TEST_DATABASE_URL ?? '';
const url = new URL(raw);
if (
  url.search ||
  url.hash ||
  !['postgres:', 'postgresql:'].includes(url.protocol) ||
  !['127.0.0.1', 'localhost'].includes(url.hostname) ||
  url.pathname !== '/vspodex_external_test'
)
  throw new Error('Disposable local fixture database required');
const db = createDb(raw, { max: 1 });
process.env.EXTERNAL_LIVE_PAGES_ENABLED = '1';
const person = '11111111-1111-4111-8111-111111111111';
const host = '22222222-2222-4222-8222-222222222222';
const channel = '33333333-3333-4333-8333-333333333333';
const action = process.argv[2] ?? 'seed';
async function main() {
  try {
    if (action === 'seed') {
      await db.execute(sql`UPDATE external_live_control SET enabled=true`);
      await db.execute(sql`INSERT INTO channel(id,slug,display_name,primary_platform,review_status,is_active)
      VALUES(${channel}::uuid,'external-live-test','External live test','youtube','approved',true) ON CONFLICT(id) DO NOTHING`);
      await db.execute(sql`INSERT INTO stream(id,channel_id,platform,platform_video_id,title,status,actual_start_at)
      VALUES(${host}::uuid,${channel}::uuid,'youtube','YWHHQlYuiGI','Permanent destination fixture','live',now()) ON CONFLICT(id) DO NOTHING`);
      await db.execute(sql`INSERT INTO external_streamer(id,raw_name,display_name,platform,platform_channel_id,platform_handle,channel_url,
      secondary_platform,secondary_channel_id,secondary_handle,secondary_channel_url,review_status)
      VALUES(${person}::uuid,'external live fixture','External live fixture','youtube','UCfixture','fixture','https://www.youtube.com/@fixture',
      'twitch','264909001','kagura0mea','https://www.twitch.tv/kagura0mea','approved') ON CONFLICT(id) DO NOTHING`);
      await db.execute(sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,raw_name,review_status,confidence,source)
      SELECT ${host}::uuid,${person}::uuid,'external live fixture','approved',1,'manual:grok-review'
      WHERE NOT EXISTS(SELECT 1 FROM stream_collaborator WHERE stream_id=${host}::uuid AND external_streamer_id=${person}::uuid)`);
    } else if (action === 'reject') {
      await db.execute(
        sql`UPDATE external_streamer SET review_status='rejected' WHERE id=${person}::uuid`,
      );
    } else if (['live', 'restart', 'offline', 'error'].includes(action)) {
      await db.execute(
        sql`UPDATE external_streamer SET review_status='approved' WHERE id=${person}::uuid`,
      );
      await db.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now(),lease_until=NULL,lease_token=NULL,wanted_until=now()+interval '1 hour'
      WHERE external_streamer_id=${person}::uuid`);
      for (const platform of ['youtube', 'twitch'] as const) {
        const claim = (await claimExternalLive(db, platform)).find(
          (c) => c.external_streamer_id === person,
        );
        if (!claim) throw new Error(`No ${platform} fixture claim`);
        const stream: PlatformStream = {
          platformVideoId:
            platform === 'youtube'
              ? action === 'restart'
                ? 'aqz-KE-bpKQ'
                : 'jNQXAC9IVRw'
              : action === 'restart'
                ? '1234567891'
                : '1234567890',
          title:
            action === 'restart'
              ? 'Restarted fixture broadcast'
              : 'Verified fixture broadcast',
          description: null,
          thumbnailUrl: null,
          status: 'live',
          actualStartAt: new Date(Date.now() - 1000),
          actualEndAt: null,
          scheduledStartAt: null,
          concurrentViewers: 1,
          isMembersOnly: false,
          hasArchive: false,
          gameNameRaw: null,
        };
        await finishExternalLive(
          db,
          claim,
          action === 'error'
            ? { unavailable: true }
            : {
                streams: action === 'offline' ? [] : [stream],
                observedAt: new Date(),
              },
        );
      }
    } else throw new Error('Unknown fixture action');
    console.log(`Local external-live fixture: ${action}`);
  } finally {
    await db.$client.end();
  }
}
void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
