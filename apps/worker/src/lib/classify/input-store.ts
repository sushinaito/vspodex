import type { SqlExecutor } from '@tsukimi/db';
import type { RawCandidateRow } from './candidates';
import type { ExhaustionRecord } from '../model-exhaustion';

export interface GuardTables { block: boolean; exhaustion: boolean }
export interface ClassifierCandidateQuery {
  batch: number;
  model: string;
  excludeBlocked: boolean;
  excludedIds: readonly string[];
  recentDays: number;
  backlogCap: number;
}
/** Explicit native inputs for the shared classifier algorithms. Classification,
 * collaboration and event writes have a separate atomic storage boundary.
 */
export interface ClassifierInputStore {
  readonly classifierStorage: 'd1';
  reserveRequest(model: string, cap: number): Promise<Array<{ reserved: number }>>;
  probeGuards(): Promise<GuardTables>;
  writeBlock(streamId: string, model: string, reason: string, ttlDays: number): Promise<void>;
  writeExhaustion(record: ExhaustionRecord): Promise<void>;
  readExhaustion(day: string): Promise<Array<{ model: string; resetAt: unknown }>>;
  deleteExpiredBlocks(): Promise<void>;
  candidates(input: ClassifierCandidateQuery): Promise<RawCandidateRow[]>;
}
export type ClassifierInputDb = SqlExecutor | ClassifierInputStore;
export function isNativeClassifierStore(db: ClassifierInputDb): db is ClassifierInputStore {
  return 'classifierStorage' in db && db.classifierStorage === 'd1';
}
