import type { NotificationOutcome } from '@tsukimi/db';
import type { PendingCandidate } from './discord-notify';

export class NotificationStorageError extends Error {}

export interface NotificationDelivery {
  readonly attempts: number;
  beforeSend(timeoutMs: number): void;
  settle(outcome: NotificationOutcome, message: string | null): Promise<void>;
  retry(message: string): Promise<void>;
}

/** Explicit dependency; omission keeps the existing PostgreSQL transaction. */
export interface NotificationStore {
  readonly storage: 'd1';
  select(limit: number, signal?: AbortSignal): Promise<PendingCandidate[]>;
  withClaim<T>(id: string, deliver: (session: NotificationDelivery) => Promise<T>, signal?: AbortSignal): Promise<T | null>;
  prune(before: Date): Promise<void>;
}

export function assertNotificationStore(store: NotificationStore | undefined): void {
  if (store !== undefined && (!store || store.storage !== 'd1' ||
      ['select', 'withClaim', 'prune'].some(key => typeof store[key as keyof NotificationStore] !== 'function'))) {
    throw new Error('A complete native notification store is required');
  }
}
