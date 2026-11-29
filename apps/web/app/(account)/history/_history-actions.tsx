'use client';

/**
 * Client controls for /history. Both call their action and then
 * `router.refresh()` rather than relying on `revalidatePath` — see the note in
 * `lib/actions/watch-history.ts`.
 */

import { createContext, useContext, useState, useTransition, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { useI18n } from '@/components/i18n-provider';
import {
  clearWatchHistoryAction,
  deleteWatchHistoryEntryAction,
} from '@/lib/actions/watch-history';

interface RowState {
  setHidden: (hidden: boolean) => void;
  failed: boolean;
  setFailed: (failed: boolean) => void;
}

const RowContext = createContext<RowState | null>(null);

/**
 * One history row. Holds the row's optimistic-removal state so the remove
 * button can take the WHOLE row away at once (not just itself), and the row
 * comes back with an error if the delete fails.
 */
export function HistoryRow({ className, children }: { className: string; children: ReactNode }) {
  const [hidden, setHidden] = useState(false);
  const [failed, setFailed] = useState(false);
  if (hidden) return null;
  return (
    <RowContext.Provider value={{ setHidden, failed, setFailed }}>
      <li className={className}>{children}</li>
    </RowContext.Provider>
  );
}

export function RemoveHistoryEntryButton({ entryId }: { entryId: string }) {
  const { t } = useI18n();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const row = useContext(RowContext);

  return (
    <>
      <button
        type="button"
        className="ts-hist-remove"
        aria-label={t('history.remove')}
        title={t('history.remove')}
        disabled={pending}
        onClick={() => {
          // Optimistic: the row disappears immediately and comes back only if
          // the delete actually failed.
          row?.setFailed(false);
          row?.setHidden(true);
          startTransition(async () => {
            try {
              await deleteWatchHistoryEntryAction(entryId);
              router.refresh();
            } catch {
              row?.setHidden(false);
              row?.setFailed(true);
            }
          });
        }}
      >
        ×
      </button>
      {row?.failed && (
        <span className="ts-hist-error" role="alert">
          {t('history.removeError')}
        </span>
      )}
    </>
  );
}

export function ClearHistoryButton() {
  const { t } = useI18n();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [failed, setFailed] = useState(false);

  return (
    <>
      {failed && (
        <span className="ts-hist-error" role="alert">
          {t('history.clearError')}
        </span>
      )}
      <button
        type="button"
        className="ts-hist-clear"
        disabled={pending}
        onClick={() => {
          // Wiping every row is not recoverable, so it gets a confirm. The
          // single-row remove doesn't — it's one click to re-watch and restore.
          if (!window.confirm(t('history.clearConfirm'))) return;
          setFailed(false);
          startTransition(async () => {
            try {
              await clearWatchHistoryAction();
              router.refresh();
            } catch {
              // The list is untouched, so say the clear did not happen.
              setFailed(true);
            }
          });
        }}
      >
        {t('history.clearAll')}
      </button>
    </>
  );
}
