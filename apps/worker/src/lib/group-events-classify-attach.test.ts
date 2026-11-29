import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { WorkerDb } from './db';
import { tryAttachStreamToExistingEvent } from './group-events';

// Failure mode: the classifier reaches an old archive (backfill, or a late
// first classification) whose approved collaborators are members of a CURRENT
// open collab event. Without a time gate the archive joins that event forever
// (stream_event_stream.stream_id is the PK; nothing deletes from it), the
// event's starts_at is recomputed back to the archive, and enough strays push
// the event past the collab-size cap so its real "feat." chips disappear.
// Production example: a 2020-11-14 Among Us stream joined the 2026-09-30
// APEX trio event on 2026-10-02. Expected: only a stream that actually
// co-broadcast with the shared collaborators' event streams may attach.
const pg = new PGlite();
const base = drizzle(pg);
// Production's postgres-js driver returns raw execute() results as a row
// array; PGlite wraps them in { rows }. Unwrap so the code under test sees
// the production shape, and keep the query builder for its select/insert.
const db = new Proxy(base, {
  get(target, key) {
    if (key === 'execute')
      return async (query: Parameters<typeof base.execute>[0]) => (await target.execute(query)).rows;
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  },
}) as unknown as WorkerDb;
const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const event = id(900);
const [runa, lisa, nazuna, ren] = [id(101), id(102), id(103), id(104)];
const candidate = id(50);

beforeAll(async () => {
  await pg.exec(`
    CREATE TABLE stream (id uuid PRIMARY KEY, channel_id uuid, status text,
      is_hidden boolean DEFAULT false, actual_start_at timestamptz,
      scheduled_start_at timestamptz, actual_end_at timestamptz,
      created_at timestamptz DEFAULT now());
    CREATE TABLE stream_event (id uuid PRIMARY KEY, starts_at timestamptz,
      ends_at timestamptz, updated_at timestamptz DEFAULT now());
    CREATE TABLE stream_event_stream (stream_id uuid PRIMARY KEY, event_id uuid NOT NULL,
      added_reason text, added_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE stream_collaborator (stream_id uuid, matched_channel_id uuid,
      review_status text);
  `);
}, 30000);
afterAll(() => pg.close());

async function addStream(n: number, channel: string, status: string, start: string, end: string | null) {
  await pg.query(`INSERT INTO stream(id,channel_id,status,actual_start_at,scheduled_start_at,actual_end_at)
    VALUES ($1,$2,$3,$4,$4,$5)`, [id(n), channel, status, start, end]);
}

beforeEach(async () => {
  await pg.exec('TRUNCATE stream, stream_event, stream_event_stream, stream_collaborator');
  // The APEX trio: three POVs of one collab, 2026-09-30 11:32–14:20 UTC.
  await pg.query("INSERT INTO stream_event(id,starts_at) VALUES ($1,'2026-09-30T11:32:00Z')", [event]);
  await addStream(1, runa, 'ended', '2026-09-30T11:32:00Z', '2026-09-30T14:16:00Z');
  await addStream(2, lisa, 'ended', '2026-09-30T11:33:00Z', '2026-09-30T14:20:00Z');
  await addStream(3, nazuna, 'ended', '2026-09-30T11:33:00Z', '2026-09-30T14:15:00Z');
  for (const n of [1, 2, 3])
    await pg.query("INSERT INTO stream_event_stream(stream_id,event_id,added_reason) VALUES ($1,$2,'collab_overlap:3_shared')", [id(n), event]);
});

async function membership() {
  return (await pg.query<{ event_id: string; added_reason: string }>(
    'SELECT event_id, added_reason FROM stream_event_stream WHERE stream_id=$1', [candidate])).rows;
}

async function eventStart() {
  return (await pg.query<{ starts_at: Date }>('SELECT starts_at FROM stream_event WHERE id=$1', [event])).rows[0]!.starts_at;
}

async function candidateNaming(start: string, end: string | null, status = 'ended') {
  await pg.query(`INSERT INTO stream(id,channel_id,status,actual_start_at,scheduled_start_at,actual_end_at)
    VALUES ($1,$2,$3,$4,$4,$5)`, [candidate, ren, status, start, end]);
  for (const partner of [runa, lisa])
    await pg.query("INSERT INTO stream_collaborator VALUES ($1,$2,'approved')", [candidate, partner]);
}

describe('classify-time attach to an existing collab event', () => {
  it('does not pull a years-old archive into a current event that shares its collaborators', async () => {
    await candidateNaming('2020-11-14T13:02:00Z', '2020-11-14T15:49:00Z');
    expect(await tryAttachStreamToExistingEvent(db, candidate)).toBeNull();
    expect(await membership()).toEqual([]);
    expect((await eventStart()).toISOString()).toBe('2026-09-30T11:32:00.000Z');
  });

  it('does not attach the same collaborators’ broadcast from the next day', async () => {
    await candidateNaming('2026-10-01T11:30:00Z', '2026-10-01T14:00:00Z');
    expect(await tryAttachStreamToExistingEvent(db, candidate)).toBeNull();
    expect(await membership()).toEqual([]);
  });

  it('needs the co-broadcast for each shared collaborator, not just one', async () => {
    // Lisa's event POV moves to the next day: only Runa still overlaps, so
    // one shared co-broadcasting collaborator is below the threshold of two.
    await pg.query("UPDATE stream SET actual_start_at='2026-10-01T11:33:00Z', scheduled_start_at='2026-10-01T11:33:00Z', actual_end_at='2026-10-01T14:20:00Z' WHERE id=$1", [id(2)]);
    await candidateNaming('2026-09-30T11:40:00Z', '2026-09-30T14:00:00Z');
    expect(await tryAttachStreamToExistingEvent(db, candidate)).toBeNull();
    expect(await membership()).toEqual([]);
  });

  it('still attaches a POV that broadcast alongside the event, including one classified after it ended', async () => {
    await candidateNaming('2026-09-30T11:40:00Z', '2026-09-30T14:00:00Z');
    expect(await tryAttachStreamToExistingEvent(db, candidate)).toMatchObject({
      eventId: event, method: 'collab_overlap', reason: 'existing:2_shared', created: false,
    });
    expect(await membership()).toEqual([{ event_id: event, added_reason: 'collab_overlap_existing:2_shared' }]);
  });

  it('still attaches a live POV whose end is not known yet', async () => {
    await candidateNaming('2026-09-30T12:10:00Z', null, 'live');
    expect(await tryAttachStreamToExistingEvent(db, candidate)).toMatchObject({ eventId: event });
  });

  it('requires the broadcasts to overlap, not just to start within six hours', async () => {
    // Anchors 3.5h apart (inside the window) but the candidate ended before
    // any member started: same slot, different broadcast.
    await candidateNaming('2026-09-30T08:00:00Z', '2026-09-30T10:00:00Z');
    expect(await tryAttachStreamToExistingEvent(db, candidate)).toBeNull();
    expect(await membership()).toEqual([]);
  });

  it('counts a channel with several POVs in the event once, and only by an overlapping POV', async () => {
    // Runa has a second POV in the event the next day (no overlap) and a
    // third overlapping restart; Lisa overlaps. Two channels, never three.
    await addStream(4, runa, 'ended', '2026-10-01T11:00:00Z', '2026-10-01T13:00:00Z');
    await addStream(5, runa, 'ended', '2026-09-30T14:17:00Z', '2026-09-30T15:00:00Z');
    for (const n of [4, 5])
      await pg.query("INSERT INTO stream_event_stream(stream_id,event_id,added_reason) VALUES ($1,$2,'hashtag:restart')", [id(n), event]);
    await candidateNaming('2026-09-30T11:40:00Z', '2026-09-30T14:30:00Z');
    expect(await tryAttachStreamToExistingEvent(db, candidate)).toMatchObject({ eventId: event, reason: 'existing:2_shared' });
  });

  it('anchors a not-yet-started scheduled POV on its scheduled start', async () => {
    await pg.query(`INSERT INTO stream(id,channel_id,status,actual_start_at,scheduled_start_at,actual_end_at)
      VALUES ($1,$2,'scheduled',NULL,'2026-09-30T12:00:00Z',NULL)`, [candidate, ren]);
    for (const partner of [runa, lisa])
      await pg.query("INSERT INTO stream_collaborator VALUES ($1,$2,'approved')", [candidate, partner]);
    expect(await tryAttachStreamToExistingEvent(db, candidate)).toMatchObject({ eventId: event });
  });

  it('treats a member with no recorded end as broadcasting for six hours from its start', async () => {
    // Members still live (no end): a candidate starting 5h in overlaps the
    // assumed window; one starting 7h in is outside the six-hour anchor bound.
    await pg.query('UPDATE stream SET actual_end_at=NULL, status=$1 WHERE id IN ($2,$3)', ['live', id(1), id(2)]);
    await candidateNaming('2026-09-30T16:40:00Z', '2026-09-30T18:00:00Z');
    expect(await tryAttachStreamToExistingEvent(db, candidate)).toMatchObject({ eventId: event });
    await pg.exec('TRUNCATE stream_collaborator');
    await pg.query('DELETE FROM stream_event_stream WHERE stream_id=$1', [candidate]);
    await pg.query("UPDATE stream SET actual_start_at='2026-09-30T18:40:00Z', scheduled_start_at='2026-09-30T18:40:00Z', actual_end_at='2026-09-30T20:00:00Z' WHERE id=$1", [candidate]);
    for (const partner of [runa, lisa])
      await pg.query("INSERT INTO stream_collaborator VALUES ($1,$2,'approved')", [candidate, partner]);
    expect(await tryAttachStreamToExistingEvent(db, candidate)).toBeNull();
  });
});
