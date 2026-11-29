import {
  setYouTubeQuotaAdmission, setYouTubeQuotaListener,
  resolveYouTubeDailyQuotaLimit, type YouTubeAdmission,
} from '@tsukimi/platform';
import { createYouTubeAdmission as createPostgresAdmission } from '@tsukimi/db';
import { db } from './db';
import {
  recordQuotaFireAndForget, drainQuotaAccounting, getQuotaSnapshot, type QuotaSnapshot,
} from './quota';

export interface WorkerYouTubeQuotaRuntime {
  admission: YouTubeAdmission;
  onQuotaSpent(units: number, op: string, apiKeySuffix: string): void;
  drain(): Promise<void>;
  snapshot(): Promise<QuotaSnapshot>;
}
const dailyLimit = () => resolveYouTubeDailyQuotaLimit(process.env.YOUTUBE_DAILY_QUOTA_LIMIT);

/** Registration does no I/O. Install once before any producer, then drain the
 * same runtime after producers stop. Selecting a database is explicit.
 */
export function installWorkerYouTubeQuotaRuntime(runtime: WorkerYouTubeQuotaRuntime): WorkerYouTubeQuotaRuntime {
  setYouTubeQuotaListener(runtime.onQuotaSpent);
  setYouTubeQuotaAdmission(runtime.admission);
  return runtime;
}

export function createPostgresWorkerQuotaRuntime(): WorkerYouTubeQuotaRuntime {
  return {
    admission: createPostgresAdmission(db, dailyLimit()),
    onQuotaSpent: recordQuotaFireAndForget,
    drain: drainQuotaAccounting,
    snapshot: getQuotaSnapshot,
  };
}
