import type { ViewerRetentionReceipt, runViewerRetentionBatches } from '../viewer-retention';
import type { extractSourceSpan } from '../clip-source-span';
export type Span = NonNullable<ReturnType<typeof extractSourceSpan>>;
export type SpanRow = { id: string; description: string | null; duration_seconds: number | null; source_platform_video_id: string | null };
export type RetentionTotals = Awaited<ReturnType<typeof runViewerRetentionBatches>>;
export interface OperatorStore {
  prune(days: number, signal: AbortSignal, conversion: boolean): Promise<{tiered:true; totals:RetentionTotals}|{tiered:false; deleted:number}>;
  spans(limit: number, after: string|null, signal: AbortSignal): Promise<SpanRow[]>;
  writeSpan(id: string, span: Span, signal: AbortSignal): Promise<void>;
}
export type ViewerMaintenance = (limit:number, days:number, conversion:boolean, signal:AbortSignal,timeoutMs?:number)=>Promise<ViewerRetentionReceipt>;
export function assertOperatorStore(store: OperatorStore):void {
  if (!store || ['prune','spans','writeSpan'].some(key => typeof (store as unknown as Record<string,unknown>)[key] !== 'function')) throw Error('A complete operator store is required');
}
