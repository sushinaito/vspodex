import { Suspense, type ComponentProps } from 'react';
import { Icon } from '@/components/console/icon';
import { NotesPanel } from './_notes';
import styles from './deferred-notes.module.css';

type NotesProps = ComponentProps<typeof NotesPanel>;
type DeferredProps = Omit<NotesProps, 'initialNotes'> & {
  initialNotes: Promise<NotesProps['initialNotes']>;
};

/** The player can render while notes load; no editable empty drawer is mounted. */
export function DeferredNotes({
  label,
  loadingLabel,
  ...props
}: DeferredProps & { label: string; loadingLabel: string }) {
  return (
    <span className={`ts-watch-notes-slot ${styles.slot}`}>
      {/* Reserve the translated label and count so resolving the slot does not
          wrap the toolbar. This sizer is neither focusable nor announced. */}
      <span className={`ts-watch-action ${styles.sizer}`} aria-hidden>
        <Icon name="note" size={16} />
        <span>{label}</span>
        <span className="ts-watch-notes-trigger__badge">000</span>
      </span>
      <Suspense fallback={
        <button type="button" className="ts-watch-action" disabled aria-busy="true" aria-label={`${label}: ${loadingLabel}`}>
          <Icon name="note" size={16} />
          <span>{label}</span>
        </button>
      }>
        <ResolvedNotes {...props} />
      </Suspense>
    </span>
  );
}

async function ResolvedNotes({ initialNotes, ...props }: DeferredProps) {
  // A separately bounded session can degrade independently of the notes read.
  // Never pass private notes into a signed-out-looking client component.
  return <NotesPanel {...props} initialNotes={props.signedIn ? await initialNotes : []} />;
}
