import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { applyChannelSnapshot, channelPlatformLink, eq, pickPollIntervalSeconds, sql, type SnapshotStream } from '@tsukimi/db';
import { retireStaleAutoHides, finishScheduledReconciliation, staleScheduledSelector } from './reconcile-stale-scheduled';
import { admitLegacyPoll, applyOwnedPoll, claimPoll } from './poll-lease';
import type { WorkerDb, WorkerTx } from './db';

const url = process.env.TSUKIMI_TEST_DATABASE_URL;
if (!url || !['127.0.0.1','localhost'].includes(new URL(url).hostname)
  || new URL(url).pathname !== '/tsukimi_pr_test') throw Error('Disposable PostgreSQL required');
const ns = `yt_${randomUUID().replaceAll('-','')}`;
const options = { max: 1, prepare: false, max_pipeline: 0, onnotice: () => {}, connection: { search_path: ns + ',public' } };
const admin = postgres(url, options), left = postgres(url, options), right = postgres(url, options);
const db = drizzle(left) as unknown as WorkerDb, peer = drizzle(right) as unknown as WorkerDb;
const row = { link_id: randomUUID(), channel_id: randomUUID(), platform: 'youtube' as const, platform_channel_id: 'UCfixture' };
const start = new Date(Date.now() - 120_000), end = new Date(Date.now() - 60_000);
const video = 'abcdefghijk';
const sample = (over: Partial<SnapshotStream> = {}): SnapshotStream => ({
  platformVideoId: video, title: 'stream', description: null, status: 'live', scheduledStartAt: null,
  actualStartAt: start, actualEndAt: null, concurrentViewers: null, thumbnailUrl: null,
  isMembersOnly: false, hasArchive: true, gameNameRaw: null, ...over,
});
const args = (snapshot: SnapshotStream) => ({ channelId: row.channel_id, platform: row.platform,
  streams: [snapshot], skipOrphanReconciliation: true });
function gate() { let release!: () => void; const promise = new Promise<void>(r => release = r); return { promise, release }; }

beforeAll(async () => {
  // Test-only fixture is loaded by URL so worker builds do not pull db/src
  // into their rootDir or expose fixtures as production package exports.
  const { createYouTubeTestFixture } = await import(new URL(
    '../../../../packages/db/src/youtube-test-fixture.ts', import.meta.url,
  ).href);
  await createYouTubeTestFixture(admin, ns, new Date().toISOString());
  await admin.unsafe(`ALTER TABLE ${ns}.channel_platform_link ADD COLUMN id uuid DEFAULT gen_random_uuid(),
    ADD COLUMN last_polled_at timestamptz, ADD COLUMN last_successful_poll_at timestamptz,
    ADD COLUMN poll_interval_seconds integer DEFAULT 300, ADD COLUMN poll_lease_owner uuid,
    ADD COLUMN poll_lease_expires_at timestamptz;`);
});
beforeEach(async () => {
  await admin.unsafe(`TRUNCATE ${ns}.stream,${ns}.channel,${ns}.channel_platform_link,
    ${ns}.stream_status_history,${ns}.stream_viewer_snapshot,${ns}.notification_outbox;
    UPDATE ${ns}.youtube_status_control SET mode='legacy',strict_since=NULL;`);
  await admin.unsafe(`INSERT INTO ${ns}.channel VALUES($1,true,'approved');`, [row.channel_id]);
  await admin.unsafe(`INSERT INTO ${ns}.channel_platform_link(channel_id,platform,platform_channel_id,id)
    VALUES($1,'youtube',$2,$3)`, [row.channel_id,row.platform_channel_id,row.link_id]);
});
afterAll(async () => { await left.end(); await right.end(); await admin.unsafe(`DROP SCHEMA ${ns} CASCADE`); await admin.end(); });

async function state() {
  return (await admin.unsafe(`SELECT status,actual_end_at,concurrent_viewers,is_hidden,hidden_reason,title,
    xmin::text AS version FROM ${ns}.stream WHERE platform_video_id=$1`, [video]))[0]!;
}
async function effects() {
  return (await admin.unsafe(`SELECT
    (SELECT count(*)::int FROM ${ns}.stream_status_history) AS history,
    (SELECT count(*)::int FROM ${ns}.notification_outbox) AS notifications,
    (SELECT count(*)::int FROM ${ns}.stream_viewer_snapshot) AS viewers`))[0]!;
}
// Wait for a real PostgreSQL lock wait, not a timing guess. The control
// connection stays independent of each writer's single-connection pool.
async function blocked(pid: number) {
  for (let i = 0; i < 100; i++) {
    const [r] = await admin`SELECT cardinality(pg_blocking_pids(${pid})) > 0 AS waiting`;
    if (r!.waiting) return;
    await new Promise(r => setTimeout(r, 10));
  }
  throw Error('Contender never waited on the writer lock');
}
async function cadence(tx: WorkerTx, snapshot: SnapshotStream) {
  const result = await applyChannelSnapshot(tx, args(snapshot));
  await tx.update(channelPlatformLink).set({ lastPolledAt: new Date(), pollIntervalSeconds: pickPollIntervalSeconds(result) })
    .where(eq(channelPlatformLink.id, row.link_id));
  return result;
}
const writers = ['regular', 'leased', 'websub', 'reconciliation'] as const;
type Writer = typeof writers[number];
async function prepareWriter(kind: Writer) {
  const owner = kind === 'leased' ? await claimPoll(peer, row) : null;
  if (kind === 'leased') expect(owner).toBeTruthy();
  return (snapshot: SnapshotStream) => {
    if (kind === 'leased') return applyOwnedPoll(peer, row, owner!, tx => cadence(tx, snapshot));
    if (kind === 'reconciliation') return applyChannelSnapshot(peer, args(snapshot));
    return peer.transaction(async tx => {
      if (kind === 'regular') expect(await admitLegacyPoll(tx, row)).toBe(true);
      return cadence(tx, snapshot);
    });
  };
}

describe('shared snapshot writer protocol (real two-connection PostgreSQL)', () => {
  for (const kind of writers) for (const status of ['scheduled','live'] as const) for (const metadata of [false,true]) {
    it(`${kind}: waits for ${status}→ended, then ${metadata ? 'updates metadata only' : 'handles empty RETURNING'}`, async () => {
      // First seed through actual ingestion, then clear only setup side effects.
      await applyChannelSnapshot(db, args(sample({ status, actualStartAt: status === 'scheduled' ? null : start })));
      await admin.unsafe(`TRUNCATE ${ns}.stream_status_history,${ns}.notification_outbox`);
      const write = await prepareWriter(kind); // lease claimed before the competing end
      const [connection] = await right`SELECT pg_backend_pid() AS pid`;
      const entered = gate(), release = gate();
      const ending = db.transaction(async tx => {
        const result = await applyChannelSnapshot(tx, args(sample({ status: 'ended', actualEndAt: end })));
        expect(result.transitions).toBe(1);
        // Automatic hide must survive rejected live, even with archive+start.
        await tx.execute(sql`UPDATE stream SET is_hidden=true,hidden_reason='youtube_no_show' WHERE platform_video_id=${video}`);
        entered.release(); await release.promise;
      });
      await entered.promise;
      const stale = write(sample(metadata ? { title: 'new title' } : {}));
      // Attach a rejection handler immediately, even on failing regressions.
      const outcome = stale.then(value => ({ value }), error => ({ error }));
      try { await blocked(Number(connection!.pid)); } finally { release.release(); }
      await ending;
      const committed = await state();
      const done = await outcome;
      if ('error' in done) throw done.error;
      expect(done.value).toMatchObject({ liveCount: 0, scheduledCount: 0, inserted: 0, updated: 1,
        transitions: 0, visibleChanges: metadata ? 1 : 0 });
      const after = await state();
      expect(after).toMatchObject({ status: 'ended', actual_end_at: end, concurrent_viewers: null,
        is_hidden: true, hidden_reason: 'youtube_no_show', title: metadata ? 'new title' : 'stream' });
      if (!metadata) expect(after.version).toBe(committed.version);
      expect(await effects()).toEqual({ history: 1, notifications: 0, viewers: 0 });
      if (kind !== 'reconciliation') {
        expect((await admin.unsafe(`SELECT poll_interval_seconds FROM ${ns}.channel_platform_link`))[0]!.poll_interval_seconds).toBe(300);
      }
      // Repeating the rejected snapshot must remain a physical no-op.
      const repeat = await applyChannelSnapshot(db, args(sample(metadata ? { title: 'new title' } : {})));
      expect(repeat.visibleChanges).toBe(0); expect((await state()).version).toBe(after.version);
    });
  }

  it('rejected live preserves microsecond end, viewers and a manual hide without a tuple write', async () => {
    await applyChannelSnapshot(db, args(sample({ status: 'ended', actualEndAt: end, concurrentViewers: 123 })));
    await admin.unsafe(`UPDATE ${ns}.stream SET actual_end_at='2026-09-24T00:00:00.123456Z',is_hidden=true,hidden_reason=NULL`);
    const before = await state();
    const r = await applyChannelSnapshot(db, args(sample()));
    expect(r).toMatchObject({ liveCount: 0, transitions: 0, visibleChanges: 0 });
    expect(await state()).toEqual(before);
    expect((await admin.unsafe(`SELECT to_char(actual_end_at,'US') AS micros FROM ${ns}.stream`))[0]!.micros).toBe('123456');
  });

  it.each([0, 42])('legacy false-end recovery accepts measured viewers=%i; no-op still samples', async viewers => {
    await applyChannelSnapshot(db, args(sample({ status: 'ended', actualEndAt: end })));
    await admin.unsafe(`TRUNCATE ${ns}.stream_status_history,${ns}.notification_outbox`);
    const r = await applyChannelSnapshot(db, args(sample({ concurrentViewers: viewers })));
    expect(r).toMatchObject({ liveCount: 1, transitions: 1, visibleChanges: 1 });
    expect(await state()).toMatchObject({ status: 'live', actual_end_at: null, concurrent_viewers: viewers });
    expect(await effects()).toEqual({ history: 1, notifications: 1, viewers: 1 });
    const version = (await state()).version;
    expect((await applyChannelSnapshot(db, args(sample({ concurrentViewers: viewers })))).transitions).toBe(0);
    expect((await state()).version).toBe(version);
    expect(await effects()).toEqual({ history: 1, notifications: 1, viewers: 2 });
  });

  it('strict provider ends remain terminal even with zero viewers', async () => {
    await admin.unsafe(`UPDATE ${ns}.youtube_status_control SET mode='fast',strict_since=now()`);
    await applyChannelSnapshot(db, args(sample({ status: 'ended', actualEndAt: end })));
    const result = await applyChannelSnapshot(db, args(sample({ concurrentViewers: 0 })));
    expect(result).toMatchObject({ liveCount: 0, transitions: 0, visibleChanges: 0 });
    expect(await state()).toMatchObject({ status: 'ended', actual_end_at: end });
    expect((await effects()).viewers).toBe(0);
  });

  for (const incomingEvidence of ['lower','equal-rounded','equal-different'] as const) for (const metadata of [false,true]) {
    it(`strict ${incomingEvidence} preserves exact retained timestamps (${metadata ? 'metadata' : 'physical no-op'})`, async () => {
      await admin.unsafe(`UPDATE ${ns}.youtube_status_control SET mode='fast',strict_since=now()`);
      const preciseStart = new Date('2026-09-23T23:00:00.123Z');
      const preciseEnd = new Date('2026-09-24T00:00:00.654Z');
      await applyChannelSnapshot(db, args(sample({ status:'ended',actualStartAt:preciseStart,actualEndAt:preciseEnd })));
      await admin.unsafe(`UPDATE ${ns}.stream SET actual_start_at='2026-09-23T23:00:00.123456Z',
        actual_end_at='2026-09-24T00:00:00.654321Z'`);
      const before = await state();
      const result = await applyChannelSnapshot(db, args(sample({
        actualStartAt:preciseStart,
        status:incomingEvidence === 'lower' ? 'live' : 'ended',
        actualEndAt:incomingEvidence === 'lower' ? null : incomingEvidence === 'equal-rounded' ? preciseEnd : new Date(preciseEnd.getTime()+1000),
        ...(metadata ? {title:'changed'} : {}),
      })));
      expect(result).toMatchObject({liveCount:0,transitions:0,visibleChanges:metadata ? 1 : 0});
      const [after] = await admin.unsafe(`SELECT to_char(actual_start_at,'US') AS start_us,
        to_char(actual_end_at,'US') AS end_us,xmin::text AS version,title FROM ${ns}.stream`);
      expect(after).toMatchObject({start_us:'123456',end_us:'654321',title:metadata ? 'changed' : 'stream'});
      if (!metadata) expect(after!.version).toBe(before.version);
    });
  }

  it.each(['retirement','gone','backoff'] as const)('actual bulk %s locks channels before opposing stream order and rechecks after wait', async kind => {
    const secondVideo = 'bbbbbbbbbbb';
    const old = new Date(Date.now()-8*86400_000);
    // Physical insertion order B,A deliberately opposes the video lock order.
    await applyChannelSnapshot(db, {...args(sample()),streams:[
      sample({platformVideoId:secondVideo,status:'scheduled',scheduledStartAt:old,actualStartAt:null}),
      sample({status:'scheduled',scheduledStartAt:old,actualStartAt:null}),
    ]});
    const ids = (await admin.unsafe(`SELECT id FROM ${ns}.stream ORDER BY platform_video_id DESC`)).map(r=>r.id as string);
    const entered = gate(), proceed = gate();
    const first = db.transaction(async tx => {
      await tx.execute(sql`SELECT lock_channel_snapshot(${row.channel_id}::uuid,'youtube')`);
      await tx.execute(sql`SELECT id FROM stream WHERE platform_video_id=${video} FOR UPDATE`);
      entered.release(); await proceed.promise;
      // An unordered bulk UPDATE would already own B while waiting for A.
      await tx.execute(sql`SELECT id FROM stream WHERE platform_video_id=${secondVideo} FOR UPDATE NOWAIT`);
      await applyChannelSnapshot(tx, {...args(sample()),streams:[sample(),sample({platformVideoId:secondVideo})]});
      return tx.execute(sql`SELECT platform_video_id,xmin::text AS version FROM stream ORDER BY platform_video_id`);
    });
    await entered.promise;
    const [connection] = await right`SELECT pg_backend_pid() AS pid`;
    const second = peer.transaction(async tx => {
      // Force the opposing heap order for the negative control's old UPDATE.
      await tx.execute(sql`SET LOCAL enable_indexscan=off; SET LOCAL enable_bitmapscan=off`);
      return kind === 'retirement' ? retireStaleAutoHides(tx as never)
        : finishScheduledReconciliation(tx as never,ids,kind === 'gone' ? ids : []);
    });
    const outcome = second.then(value=>({value}),error=>({error}));
    try { await blocked(Number(connection!.pid)); } finally { proceed.release(); }
    const committed = await first;
    const done = await outcome;
    if ('error' in done) throw done.error;
    expect(done.value).toEqual(kind === 'retirement' ? {twitchSegmentsHidden:0,youtubeNoshowsHidden:0} : 0);
    expect(await admin.unsafe(`SELECT platform_video_id,xmin::text AS version FROM ${ns}.stream ORDER BY platform_video_id`)).toEqual(committed);
    expect((await admin.unsafe(`SELECT count(*)::int AS n FROM ${ns}.stream WHERE is_hidden`))[0]!.n).toBe(0);
  });

  it.each(['future','recent','removed','refreshed','moderator','inactive'] as const)(
    'gone completion rechecks %s candidate after waiting for a newer writer', async change => {
      const overdue = new Date(Date.now()-4*3600_000);
      const future = new Date(Date.now()+86400_000);
      await applyChannelSnapshot(db,args(sample({status:'scheduled',scheduledStartAt:overdue,actualStartAt:null})));
      await admin.unsafe(`UPDATE ${ns}.stream SET updated_at=now()-interval '2 days'`);
      // This is the real pre-HTTP candidate set; the omitted ID is now stale.
      const candidates = await db.execute(staleScheduledSelector());
      expect(candidates).toHaveLength(1);
      const id = candidates[0]!.id as string;
      const entered = gate(), proceed = gate();
      const newer = db.transaction(async tx => {
        await tx.execute(sql`SELECT lock_channel_snapshot(${row.channel_id}::uuid,'youtube')`);
        entered.release(); await proceed.promise;
        if (change === 'inactive') {
          await tx.execute(sql`UPDATE channel SET is_active=false WHERE id=${row.channel_id}`);
        } else if (change === 'moderator') {
          await tx.execute(sql`UPDATE stream SET is_hidden=true,hidden_reason=NULL WHERE id=${id}`);
        } else {
          await applyChannelSnapshot(tx,args(sample({status:'scheduled',actualStartAt:null,
            title:'newer schedule',scheduledStartAt:change === 'future' ? future
              : change === 'recent' ? new Date(Date.now()-3600_000) : change === 'removed' ? null : overdue})));
          // Isolate the schedule guard from the independent freshness guard.
          if (change !== 'refreshed') await tx.execute(sql`UPDATE stream SET updated_at=now()-interval '2 days' WHERE id=${id}`);
        }
      });
      await entered.promise;
      const [connection] = await right`SELECT pg_backend_pid() AS pid`;
      const completion = finishScheduledReconciliation(peer as never,[id],[id]);
      const outcome = completion.then(value=>({value}),error=>({error}));
      try { await blocked(Number(connection!.pid)); } finally { proceed.release(); }
      await newer;
      const done = await outcome;
      if ('error' in done) throw done.error;
      expect(done.value).toBe(0);
      expect(await state()).toMatchObject({status:'scheduled',is_hidden:change === 'moderator',hidden_reason:null});
      if (change === 'future') expect((await admin.unsafe(`SELECT scheduled_start_at FROM ${ns}.stream`))[0]!.scheduled_start_at).toEqual(future);
    },
  );

  it('retirement is bounded and preserves moderator decisions and policy reasons', async () => {
    await admin.unsafe(`INSERT INTO ${ns}.stream(channel_id,platform,platform_video_id,status,scheduled_start_at)
      SELECT $1,'youtube','old-'||i,'scheduled',now()-interval '8 days' FROM generate_series(1,205) i`,[row.channel_id]);
    expect(await retireStaleAutoHides(db as never)).toEqual({twitchSegmentsHidden:0,youtubeNoshowsHidden:200});
    expect(await retireStaleAutoHides(db as never)).toEqual({twitchSegmentsHidden:0,youtubeNoshowsHidden:5});
    await admin.unsafe(`INSERT INTO ${ns}.stream(channel_id,platform,platform_video_id,status,is_hidden,hidden_reason,scheduled_start_at)
      VALUES($1,'twitch','schedule:1','scheduled',false,NULL,now()),
      ($1,'youtube','manual','scheduled',false,'manual_unhide',now()-interval '8 days'),
      ($1,'youtube','recent','scheduled',false,NULL,now()-interval '6 days'),
      ($1,'youtube','moderator','scheduled',true,NULL,now()-interval '8 days')`,[row.channel_id]);
    expect(await retireStaleAutoHides(db as never)).toEqual({twitchSegmentsHidden:1,youtubeNoshowsHidden:0});
    const reasons = await admin.unsafe(`SELECT platform_video_id,is_hidden,hidden_reason FROM ${ns}.stream
      WHERE platform_video_id IN ('schedule:1','manual','moderator') ORDER BY platform_video_id`);
    expect(reasons).toEqual([
      {platform_video_id:'manual',is_hidden:false,hidden_reason:'manual_unhide'},
      {platform_video_id:'moderator',is_hidden:true,hidden_reason:null},
      {platform_video_id:'schedule:1',is_hidden:true,hidden_reason:'twitch_schedule_placeholder'},
    ]);
    expect((await admin.unsafe(`SELECT is_hidden FROM ${ns}.stream WHERE platform_video_id='recent'`))[0]!.is_hidden).toBe(false);
  });

  it('legacy completion hides only eligible gone rows and stamps the attempted scheduled batch', async () => {
    await admin.unsafe(`INSERT INTO ${ns}.stream(channel_id,platform,platform_video_id,status,is_hidden,hidden_reason,scheduled_start_at,updated_at)
      VALUES($1,'youtube','gone','scheduled',false,NULL,now()-interval '4 hours',now()-interval '2 days'),
      ($1,'youtube','noshow','scheduled',true,'youtube_no_show',now()-interval '8 days',now()-interval '2 days'),
      ($1,'youtube','manual','scheduled',false,'manual_unhide',now()-interval '4 hours',now()-interval '2 days')`,[row.channel_id]);
    const ids = (await admin.unsafe(`SELECT id FROM ${ns}.stream`)).map(r=>r.id as string);
    expect(await finishScheduledReconciliation(db as never,ids,ids)).toBe(2);
    const rows = await admin.unsafe(`SELECT platform_video_id,is_hidden,hidden_reason,
      updated_at>now()-interval '1 minute' AS fresh FROM ${ns}.stream ORDER BY platform_video_id`);
    expect(rows).toEqual([
      {platform_video_id:'gone',is_hidden:true,hidden_reason:'upstream_gone',fresh:true},
      {platform_video_id:'manual',is_hidden:false,hidden_reason:'manual_unhide',fresh:true},
      {platform_video_id:'noshow',is_hidden:true,hidden_reason:'upstream_gone',fresh:true},
    ]);
  });

  it('gone and backoff retain strict-mode visibility and enforce the existing provider batch bound', async () => {
    await applyChannelSnapshot(db,args(sample({status:'scheduled',actualStartAt:null})));
    const id = (await admin.unsafe(`SELECT id FROM ${ns}.stream`))[0]!.id as string;
    await admin.unsafe(`UPDATE ${ns}.stream SET updated_at=now()-interval '1 day';
      UPDATE ${ns}.youtube_status_control SET mode='fast',strict_since=now()`);
    expect(await finishScheduledReconciliation(db as never,[id],[id])).toBe(0);
    expect((await state()).is_hidden).toBe(false);
    expect((await admin.unsafe(`SELECT updated_at>now()-interval '1 minute' AS fresh FROM ${ns}.stream`))[0]!.fresh).toBe(true);
    await expect(finishScheduledReconciliation(db as never,Array(51).fill(id),[])).rejects.toThrow();
    await expect(finishScheduledReconciliation(db as never,[id],[randomUUID()])).rejects.toThrow();
  });

  it('opposite commit order: WebSub holds channel+link through cadence; lease claim waits without deadlock', async () => {
    const entered = gate(), release = gate();
    const websub = db.transaction(async tx => {
      await cadence(tx, sample()); entered.release(); await release.promise;
    });
    await entered.promise;
    const [connection] = await right`SELECT pg_backend_pid() AS pid`;
    const claim = claimPoll(peer, row);
    const outcome = claim.then(value => ({ value }), error => ({ error }));
    try { await blocked(Number(connection!.pid)); } finally { release.release(); }
    await websub;
    expect(await outcome).toEqual({ value: null }); // fresh cadence made it not due
    // End writer now follows the live writer and records exactly one real end.
    expect((await applyChannelSnapshot(peer, args(sample({ status: 'ended', actualEndAt: end })))).transitions).toBe(1);
    expect((await state()).status).toBe('ended');
  });

  it.each(['claim', 'apply'] as const)('lease %s cannot take the link ahead of a snapshot holding its channel', async phase => {
    const owner = phase === 'apply' ? await claimPoll(peer, row) : null;
    const entered = gate(), proceed = gate();
    const first = db.transaction(async tx => {
      // Stop at the actual shared protocol's channel→link boundary. The old
      // leased writer took link→channel here, creating a real wait cycle.
      await tx.execute(sql`SELECT id FROM channel WHERE id=${row.channel_id}::uuid FOR UPDATE`);
      entered.release(); await proceed.promise;
      return cadence(tx, sample({ status: 'ended', actualEndAt: end }));
    });
    await entered.promise;
    const [connection] = await right`SELECT pg_backend_pid() AS pid`;
    const second = phase === 'claim' ? claimPoll(peer, row)
      : applyOwnedPoll(peer, row, owner!, tx => cadence(tx, sample()));
    const outcome = second.then(value => ({ value }), error => ({ error }));
    try { await blocked(Number(connection!.pid)); } finally { proceed.release(); }
    await first;
    const done = await outcome;
    if ('error' in done) throw done.error;
    if (phase === 'claim') expect(done.value).toBeNull();
    else expect(done.value).toMatchObject({ liveCount: 0, transitions: 0, visibleChanges: 0 });
    expect((await state()).status).toBe('ended');
    expect(await effects()).toEqual({ history: 1, notifications: 0, viewers: 0 });
  });

  it('lease expiry rolls back snapshot/history/outbox/cadence together', async () => {
    const owner = await claimPoll(db, row);
    expect(owner).toBeTruthy();
    await expect(applyOwnedPoll(db, row, owner!, async tx => {
      await cadence(tx, sample({ concurrentViewers: 0 }));
      await tx.execute(sql`UPDATE channel_platform_link SET poll_lease_expires_at=clock_timestamp()-interval '1 second'`);
    })).rejects.toThrow('Poll ownership expired before commit');
    expect(await effects()).toEqual({ history: 0, notifications: 0, viewers: 0 });
    expect(await admin.unsafe(`SELECT * FROM ${ns}.stream`)).toHaveLength(0);
    expect((await admin.unsafe(`SELECT last_polled_at,poll_lease_owner FROM ${ns}.channel_platform_link`))[0])
      .toMatchObject({ last_polled_at: null, poll_lease_owner: owner });
  });

  it('concurrent absent-row inserts produce one initial transition and notification', async () => {
    const results = await Promise.all([applyChannelSnapshot(db, args(sample())), applyChannelSnapshot(peer, args(sample()))]);
    expect(results.map(r => r.inserted).sort()).toEqual([0,1]);
    expect(await effects()).toEqual({ history: 1, notifications: 1, viewers: 0 });
  });
});
