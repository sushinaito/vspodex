import type postgres from 'postgres';
import type { ToolName } from './contracts';

export type BudgetDenial = {
  admitted: false; bucket: 'capabilities' | 'snapshots' | 'corrections' | 'rows';
  period: 'hour' | 'day'; limit: number; remaining: number; required: number; retryAt: string;
};
export class CorrectionBudgetError extends Error {
  constructor(readonly detail: BudgetDenial) {
    // Some MCP hosts display only Error.message and omit JSON-RPC error.data.
    super(`correction_budget: ${detail.bucket}/${detail.period}; limit=${detail.limit}; remaining=${detail.remaining}; required=${detail.required}; retryAt=${detail.retryAt}; defer to a later normal run`);
  }
}

/** Cache only denials. Admission is committed before the editorial transaction. */
export function createCorrectionAdmission(sql: postgres.Sql, now = Date.now) {
  const denied = new Map<string, BudgetDenial>();
  return async (name: ToolName, args: unknown) => {
    // Evidence reads share the existing durable snapshot allowance; never spend
    // editorial credits or expand the existing admission SQL's accepted tools.
    if (name==='review_find_collaborators') name='review_snapshot';
    const units = name === 'review_create_event' ? (args as {members: unknown[]}).members.length + 1
      : name === 'review_capabilities' || name === 'review_snapshot' ? 0 : 1;
    const bucket = name === 'review_capabilities' ? 'capabilities' : name === 'review_snapshot' ? 'snapshots' : 'corrections';
    for (const key of [bucket, ...(units ? ['rows'] : [])]) {
      const cached = denied.get(key);
      // A large denied event must not prevent a smaller correction that fits.
      if (cached && Date.parse(cached.retryAt) > now() && cached.remaining < (key === 'rows' ? units : 1)) {
        throw new CorrectionBudgetError({...cached,required:key === 'rows' ? units : 1});
      }
      if (cached && Date.parse(cached.retryAt) <= now()) denied.delete(key);
    }
    const [row] = await sql`SELECT public.admit_grok_correction(${name},${units}) AS admission`;
    const admission = row?.admission as BudgetDenial | {admitted:true;policy:string} | undefined;
    if (!admission) throw new Error('Correction budget unavailable');
    if (!admission.admitted) {
      denied.set(admission.bucket,admission);
      throw new CorrectionBudgetError(admission);
    }
    return admission;
  };
}
