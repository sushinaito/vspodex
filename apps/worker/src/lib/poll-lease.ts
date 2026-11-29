import { randomUUID } from 'node:crypto';
import { sql, withQueryDeadline, type Platform } from '@tsukimi/db';
import type { WorkerDb, WorkerTx } from './db';

export interface PollIdentity {
  link_id: string;
  channel_id: string;
  platform: Platform;
  platform_channel_id: string;
}
export const POLL_LEASE_SECONDS = 45;
export const POLL_TRANSACTION_MS = 10_000;
const NAMESPACE = 0x73626b78;
export function pollLockKey(row: PollIdentity): number {
  const value=row.platform+':'+row.platform_channel_id;
  let hash=0x811c9dc5;
  for(let i=0;i<value.length;i++){hash^=value.charCodeAt(i);hash=Math.imul(hash,0x01000193);}
  return hash|0;
}
const identity = (row: PollIdentity) => sql`l.id=${row.link_id}::uuid AND l.channel_id=${row.channel_id}::uuid
  AND l.platform=${row.platform} AND l.platform_channel_id=${row.platform_channel_id}
  AND c.is_active=true AND c.review_status='approved'`;
const advisory = (row: PollIdentity) => sql`SELECT pg_try_advisory_xact_lock(${NAMESPACE}::int,${pollLockKey(row)}::int) AS ok`;

// Acquire the shared writer locks BEFORE the link/token fence. Keep this a
// separate statement: eligibility must see commits made while locks waited.
async function lockPollWriter(tx: WorkerTx, row: PollIdentity): Promise<boolean> {
  const rows = await tx.execute<{ok: boolean}>(sql`SELECT lock_channel_snapshot(${row.channel_id}::uuid,${row.platform}::text) IS NOT NULL AS ok
    WHERE pg_try_advisory_xact_lock(${NAMESPACE}::int,${pollLockKey(row)}::int)`);
  return rows[0]?.ok === true;
}

export async function pollTransaction<T>(db: WorkerDb, work: (tx: WorkerTx)=>Promise<T>):Promise<T> {
  return withQueryDeadline(POLL_TRANSACTION_MS,()=>db.transaction(async tx=>{
    await tx.execute(sql`SET LOCAL statement_timeout='8s'; SET LOCAL lock_timeout='500ms'; SET LOCAL idle_in_transaction_session_timeout='10s'`);
    return work(tx);
  }));
}
/** Same advisory key as old workers; the compatible legacy path also sees leases. */
export async function admitLegacyPoll(tx: WorkerTx,row: PollIdentity):Promise<boolean> {
  // A separate statement gives eligibility a fresh READ COMMITTED snapshot
  // after the advisory lock was acquired. A same-statement CTE can be stale.
  const locked=await tx.execute<{ok:boolean}>(advisory(row));
  if(locked[0]?.ok!==true)return false;
  const rows=await tx.execute<{ok:boolean}>(sql`SELECT true AS ok
    FROM channel_platform_link l JOIN channel c ON c.id=l.channel_id
    WHERE ${identity(row)}
      AND (l.poll_lease_expires_at IS NULL OR l.poll_lease_expires_at<=clock_timestamp())
      AND (l.last_polled_at IS NULL OR l.last_polled_at<now()-make_interval(secs=>l.poll_interval_seconds))`);
  return rows[0]?.ok===true;
}
export async function claimPoll(db:WorkerDb,row:PollIdentity,owner=randomUUID()):Promise<string|null> {
  return pollTransaction(db,async tx=>{
    if (!(await lockPollWriter(tx,row))) return null;
    const rows=await tx.execute<{ok:boolean}>(sql`WITH candidate AS MATERIALIZED (
      SELECT l.id FROM channel_platform_link l JOIN channel c ON c.id=l.channel_id
      WHERE ${identity(row)}
        AND (l.poll_lease_expires_at IS NULL OR l.poll_lease_expires_at<=clock_timestamp())
        AND (l.last_polled_at IS NULL OR l.last_polled_at<now()-make_interval(secs=>l.poll_interval_seconds))
      FOR UPDATE OF l FOR SHARE OF c
    ) UPDATE channel_platform_link l SET poll_lease_owner=${owner}::uuid,
      poll_lease_expires_at=clock_timestamp()+make_interval(secs=>${POLL_LEASE_SECONDS})
      FROM candidate WHERE l.id=candidate.id RETURNING true AS ok`);
    return rows[0]?.ok===true?owner:null;
  });
}
/** The row lock and token fence protect every snapshot write in this transaction. */
export async function applyOwnedPoll<T>(db:WorkerDb,row:PollIdentity,owner:string,work:(tx:WorkerTx)=>Promise<T>):Promise<T|null> {
  return pollTransaction(db,async tx=>{
    if (!(await lockPollWriter(tx,row))) return null;
    const rows=await tx.execute<{ok:boolean}>(sql`SELECT true AS ok FROM channel_platform_link l JOIN channel c ON c.id=l.channel_id
      WHERE ${identity(row)} AND l.poll_lease_owner=${owner}::uuid
        AND l.poll_lease_expires_at>clock_timestamp() FOR UPDATE OF l FOR NO KEY UPDATE OF c`);
    if(rows[0]?.ok!==true)return null;
    const value=await work(tx);
    const released=await tx.execute<{ok:boolean}>(sql`UPDATE channel_platform_link SET poll_lease_owner=NULL,poll_lease_expires_at=NULL
      WHERE id=${row.link_id}::uuid AND poll_lease_owner=${owner}::uuid AND poll_lease_expires_at>clock_timestamp() RETURNING true AS ok`);
    if(released[0]?.ok!==true)throw Error('Poll ownership expired before commit');
    return value;
  });
}
