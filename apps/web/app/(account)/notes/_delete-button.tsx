'use client';

import { useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { useI18n } from '@/components/i18n-provider';
import { deleteNoteAction } from '@/lib/actions/notes';

export function DeleteNoteButton({
  noteId,
  className,
  onRemoved,
  onFailed,
}: {
  noteId: string;
  /** Required: each caller styles this button for its own surface. */
  className: string;
  /** Hide the whole note (true) or bring it back after a failed delete (false). */
  onRemoved: (noteId: string, removed: boolean) => void;
  /** Report whether the latest delete failed, so the board can say so. */
  onFailed: (failed: boolean) => void;
}) {
  const { t } = useI18n();
  const router = useRouter();
  const [pending, startTransition] = useTransition();

  return (
    <button
      type="button"
      className={className}
      aria-label={t('watch.notesDelete')}
      title={t('watch.notesDelete')}
      disabled={pending}
      onClick={() => {
        // A note cannot be recovered once deleted, so it asks first.
        if (!window.confirm(t('notes.deleteConfirm'))) return;
        onFailed(false);
        onRemoved(noteId, true);
        startTransition(async () => {
          try {
            await deleteNoteAction(noteId);
            router.refresh();
          } catch {
            onRemoved(noteId, false);
            onFailed(true);
          }
        });
      }}
    >
      ×
    </button>
  );
}
