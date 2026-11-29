import {sql,withQueryDeadline} from '@tsukimi/db';
import type {db} from './db';

export const VIEWER_RETENTION_LIMITS={streams:100,rows:50000,batchRows:6000,milliseconds:120000};
export interface ViewerRetentionReceipt {
  state:'ok'|'disabled'|'cycle_complete';streamId?:string;
  rolled?:number;buckets?:number;expiredRaw?:number;expiredRollups?:number;
}
export async function runViewerRetention(
  database:ReturnType<typeof db>,retentionDays:number,signal:AbortSignal,
  clock:()=>number=Date.now, allowConversion=true,
) {
  return runViewerRetentionBatches(async (limit,remainingMs)=>withQueryDeadline(Math.min(10000,remainingMs),async()=>database.transaction(async tx=>{
      await tx.execute(sql`SET LOCAL statement_timeout='8s'; SET LOCAL lock_timeout='500ms'; SET LOCAL idle_in_transaction_session_timeout='10s'`);
      const result=await tx.execute<{receipt:ViewerRetentionReceipt}>(sql`SELECT public.maintain_viewer_snapshots(${limit}::int,${retentionDays}::int,NULL::uuid,${allowConversion}::boolean) AS receipt`);
      if(!result[0]?.receipt)throw Error('Missing viewer maintenance receipt');
      return result[0].receipt;
    }),{signal,error:()=>new Error('Viewer maintenance batch deadline')}),retentionDays,signal,clock);
}

/** Shared source admission/count/time policy, independent of the SQL backend. */
export async function runViewerRetentionBatches(
  maintain:(limit:number,remainingMs:number)=>Promise<ViewerRetentionReceipt>,
  retentionDays:number,signal:AbortSignal,clock:()=>number=Date.now,
) {
  if(!Number.isInteger(retentionDays)||retentionDays<31||retentionDays>180)throw Error('Viewer rollup retention must be 31–180 days');
  const began=clock();
  const totals={streams:0,rolled:0,buckets:0,expiredRaw:0,expiredRollups:0,state:'bounded'};
  while(totals.streams<VIEWER_RETENTION_LIMITS.streams && clock()-began<VIEWER_RETENTION_LIMITS.milliseconds) {
    signal.throwIfAborted();
    const changed=totals.rolled+totals.expiredRaw+totals.expiredRollups;
    if(changed>=VIEWER_RETENTION_LIMITS.rows)break;
    const limit=Math.min(VIEWER_RETENTION_LIMITS.batchRows,VIEWER_RETENTION_LIMITS.rows-changed);
    const remainingMs=VIEWER_RETENTION_LIMITS.milliseconds-(clock()-began);
    if(remainingMs<=0)break;
    const receipt=await maintain(limit,remainingMs);
    if(receipt.state==='disabled'||receipt.state==='cycle_complete'){totals.state=receipt.state;break;}
    if(receipt.state!=='ok')throw Error('Invalid viewer maintenance receipt');
    if((receipt.rolled??0)+(receipt.expiredRaw??0)+(receipt.expiredRollups??0)>limit)throw Error('Viewer maintenance exceeded row admission');
    totals.streams++;
    for(const key of ['rolled','buckets','expiredRaw','expiredRollups'] as const) {
      const value=receipt[key];if(typeof value!=='number'||!Number.isInteger(value)||value<0)throw Error('Invalid viewer maintenance count');
      totals[key]+=value;
    }
  }
  return totals;
}
