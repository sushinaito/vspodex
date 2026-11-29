'use client';

/**
 * Watch-page notes drawer. Lets a signed-in viewer jot a short annotation
 * tied to the current playback position. Each note carries a click-to-seek
 * timestamp pill (YouTube only — Twitch JS embed seek is unreliable across
 * DVR/live so the pill is rendered as a non-clickable badge there).
 *
 * Surface model: the trigger sits below the video in default/mobile layouts
 * and moves to the header in desktop theater/multi-view, plus a
 * portaled, non-modal popup that holds the composer and existing notes list.
 * The popup is closed by default — opening it floats a small note window in
 * the bottom-right corner (like the macOS Notes / Stickies app) WITHOUT
 * dimming the page, so the stream stays fully visible and playing behind it.
 * Press Esc or hit the × button to close.
 *
 * State is local with optimistic updates: the create/delete server actions
 * are awaited but the UI mutates immediately so the textarea clears without
 * waiting on a round-trip. On error we roll back and surface a message.
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useTransition,
} from 'react';
import { createPortal } from 'react-dom';
import Link from 'next/link';
import { LocalTime } from '@/components/local-time';
import { useI18n } from '@/components/i18n-provider';
import { actionErrorText } from '@/lib/action-error';
import { createNoteAction, deleteNoteAction } from '@/lib/actions/notes';
import { SEEK_EVENT, type SeekEventDetail } from './_description';
import { getCurrentPlayerTime } from './_player-time';
import { useFocusedWatchToolbarSlot } from './_toolbar-slot';
import { formatTimecode } from '@/lib/utils';
import { captureUsage } from '@/lib/usage/client';
import { useUsageExposure } from '@/lib/usage/exposure';

interface NoteRow {
  id: string;
  body: string;
  positionSeconds: number | null;
  createdAt: string;
}

interface Props {
  streamId: string;
  platform: 'youtube' | 'twitch';
  streamStatus: 'live' | 'scheduled' | 'ended';
  /** Null when the viewer is signed out. */
  signedIn: boolean;
  initialNotes: NoteRow[];
  /** Pre-encoded redirect target so the sign-in CTA returns the user here. */
  redirectTo: string;
}

const MAX_BODY = 2000;

export function NotesPanel({
  streamId,
  platform,
  streamStatus,
  signedIn,
  initialNotes,
  redirectTo,
}: Props) {
  const { t } = useI18n();
  const toolbarSlot = useFocusedWatchToolbarSlot();
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [notes, setNotes] = useState<NoteRow[]>(initialNotes);
  const [body, setBody] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const drawerRef = useRef<HTMLDivElement | null>(null);
  useUsageExposure('notes', signedIn && streamStatus !== 'scheduled');

  // Portal target needs to be resolved on the client only.
  useEffect(() => {
    setMounted(true);
  }, []);

  // Set the `inert` attribute via the DOM API. React 19 warns on boolean
  // string serialization for this prop, so we sidestep its renderer.
  // `mounted` flips after the portal renders the drawer; without that dep
  // the effect runs first with a null ref and never gets a second chance.
  useEffect(() => {
    if (!mounted) return;
    const el = drawerRef.current;
    if (!el) return;
    el.inert = !open;
  }, [open, mounted]);

  // Re-seed if the server gave us a different note set on revalidate
  // (e.g. the user opened the page in a second tab and the route
  // revalidated after a write).
  useEffect(() => {
    setNotes(initialNotes);
  }, [streamId, initialNotes]);

  // Esc closes the drawer.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  // The popup is non-modal — it deliberately does NOT lock body scroll or dim
  // the page, so the viewer can keep watching and scrolling while jotting a
  // note, just like a floating desktop sticky note.

  // Auto-focus the composer when the popup opens, but only for signed-in
  // viewers on streams that accept new notes. Scheduled streams and
  // signed-out viewers don't get a textarea to focus.
  useEffect(() => {
    if (!open) return;
    if (!signedIn) return;
    if (streamStatus === 'scheduled') return;
    // Wait for the slide-in transition to start so focus doesn't yank the
    // viewport mid-animation on Safari.
    const id = window.setTimeout(() => {
      textareaRef.current?.focus({ preventScroll: true });
    }, 240);
    return () => window.clearTimeout(id);
  }, [open, signedIn, streamStatus]);

  const handleSubmit = useCallback(
    (e: React.FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      const trimmed = body.trim();
      if (trimmed.length === 0 || pending) return;
      const trackUsage = captureUsage();
      trackUsage('notes', 'attempted');

      const position = platform === 'youtube' ? getCurrentPlayerTime() : null;
      const tempId = `temp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const optimistic: NoteRow = {
        id: tempId,
        body: trimmed,
        positionSeconds: position != null ? Math.floor(position) : null,
        createdAt: new Date().toISOString(),
      };
      setNotes((prev) => [optimistic, ...prev]);
      setBody('');
      setError(null);

      startTransition(async () => {
        try {
          const saved = await createNoteAction({
            streamId,
            body: trimmed,
            positionSeconds: position,
          });
          if ('error' in saved) {
            trackUsage('notes', 'failed');
            setNotes((prev) => prev.filter((n) => n.id !== tempId));
            setBody(trimmed);
            const key = saved.reason === 'busy' ? 'watch.notesBusy'
              : saved.reason === 'account' ? 'watch.notesAccountFull'
              : saved.reason === 'stream' ? 'watch.notesStreamFull'
              : saved.reason === 'site' || saved.reason === 'capacity' ? 'watch.notesStorageFull'
              : saved.reason === 'scheduled' ? 'watch.notesScheduledExplainer'
              : 'watch.notesErrorGeneric';
            setError(t(key, { limit: saved.limit ?? 0 }));
            return;
          }
          setNotes((prev) => prev.map((n) => (n.id === tempId ? saved : n)));
          trackUsage('notes');
        } catch {
          trackUsage('notes', 'failed');
          setNotes((prev) => prev.filter((n) => n.id !== tempId));
          setBody(trimmed);
          setError(t('watch.notesErrorGeneric'));
        }
      });
    },
    [body, pending, platform, streamId, t],
  );

  const handleDelete = useCallback(
    (noteId: string) => {
      const prev = notes;
      setNotes((current) => current.filter((n) => n.id !== noteId));
      startTransition(async () => {
        try {
          await deleteNoteAction(noteId);
        } catch (err) {
          setNotes(prev);
          setError(actionErrorText(t, err instanceof Error ? err.message : null, 'watch.notesErrorGeneric'));
        }
      });
    },
    [notes, t],
  );

  const handleSeek = useCallback(
    (positionSeconds: number) => {
      if (platform !== 'youtube') return;
      window.dispatchEvent(
        new CustomEvent<SeekEventDetail>(SEEK_EVENT, {
          detail: { seconds: positionSeconds },
        }),
      );
    },
    [platform],
  );

  const remaining = MAX_BODY - body.length;
  const canCaptureTime = platform === 'youtube' && streamStatus !== 'scheduled';
  const isScheduled = streamStatus === 'scheduled';

  const toggle = () => setOpen((prev) => !prev);
  // In the header toolbar (theater / multi-view) the trigger matches the
  // layout switch beside it: an icon-only option with its count, like the
  // multi-view window count. In the video action row it keeps that row's
  // labelled pill.
  const trigger = toolbarSlot ? (
    <div className="ts-watch-layout">
      <button
        type="button"
        className="ts-watch-layout__option ts-watch-notes-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls="watch-notes-drawer"
        aria-label={t('watch.notesTitle')}
        title={t('watch.notesTitle')}
        onClick={toggle}
      >
        <NoteIcon size={18} />
        {notes.length > 0 && (
          <span className="ts-watch-layout__count" aria-hidden>
            {notes.length}
          </span>
        )}
      </button>
    </div>
  ) : (
    <button
      type="button"
      className={`ts-watch-action ts-watch-notes-trigger${open ? ' is-active' : ''}`}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-controls="watch-notes-drawer"
      onClick={toggle}
    >
      <NoteIcon />
      <span>{t('watch.notesTitle')}</span>
      {notes.length > 0 && (
        <span className="ts-watch-notes-trigger__badge" aria-hidden>
          {notes.length}
        </span>
      )}
    </button>
  );

  const drawer = (
    <div
      ref={drawerRef}
      className="ts-watch-notes-drawer"
      data-open={open ? 'true' : 'false'}
      aria-hidden={!open}
    >
      <aside
        id="watch-notes-drawer"
        ref={sheetRef}
        className="ts-watch-notes-drawer__sheet"
        role="dialog"
        aria-modal="false"
        aria-labelledby="watch-notes-drawer-heading"
      >
        <header className="ts-watch-notes-drawer__header">
          <div className="ts-watch-notes-drawer__title">
            <span className="ts-watch-notes-drawer__icon" aria-hidden>
              <NoteIcon size={18} />
            </span>
            <h2 id="watch-notes-drawer-heading">{t('watch.notesTitle')}</h2>
            {notes.length > 0 && (
              <span className="ts-watch-notes-drawer__count">{notes.length}</span>
            )}
          </div>
          <button
            type="button"
            className="ts-watch-notes-drawer__close"
            onClick={() => setOpen(false)}
            aria-label={t('watch.notesClose')}
          >
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden>
              <path
                d="M6 6l12 12M18 6L6 18"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                fill="none"
              />
            </svg>
          </button>
        </header>

        <div className="ts-watch-notes-drawer__body">
          {!signedIn ? (
            <div className="ts-watch-notes-drawer__signin">
              <span className="ts-watch-notes-drawer__signin-emoji" aria-hidden>
                ✦
              </span>
              {/* nofollow: a Meta (AS32934) fetcher found this link in the
                  watch HTML and requested ~43K /login?next=/watch/… pages
                  Oct 1–7. robots.txt disallows /login as well. */}
              <Link
                href={`/login?next=${encodeURIComponent(redirectTo)}`}
                prefetch={false}
                rel="nofollow"
              >
                {t('watch.notesSignInCta')}
              </Link>
            </div>
          ) : isScheduled ? (
            <>
              <p className="ts-watch-notes-drawer__hint">
                {t('watch.notesScheduledExplainer')}
              </p>
              {notes.length > 0 && (
                <ul className="ts-watch-notes-drawer__list">
                  {notes.map((n) => (
                    <NoteItem
                      key={n.id}
                      note={n}
                      platform={platform}
                      onSeek={handleSeek}
                      onDelete={handleDelete}
                    />
                  ))}
                </ul>
              )}
            </>
          ) : (
            <>
              <form className="ts-watch-notes-drawer__form" onSubmit={handleSubmit}>
                <textarea
                  ref={textareaRef}
                  className="ts-watch-notes-drawer__input"
                  value={body}
                  onChange={(e) => setBody(e.target.value.slice(0, MAX_BODY))}
                  placeholder={
                    canCaptureTime
                      ? t('watch.notesPlaceholderWithTime')
                      : t('watch.notesPlaceholderNoTime')
                  }
                  rows={3}
                  maxLength={MAX_BODY}
                  disabled={pending}
                  aria-label={t('watch.notesInputAria')}
                />
                <div className="ts-watch-notes-drawer__formfoot">
                  <span
                    className="ts-watch-notes-drawer__remaining"
                    aria-live="polite"
                  >
                    {t('watch.notesCharsRemaining', { count: remaining })}
                  </span>
                  <button
                    type="submit"
                    className="ts-watch-notes-drawer__submit"
                    disabled={body.trim().length === 0 || pending}
                  >
                    {pending ? t('watch.notesSaving') : t('watch.notesAdd')}
                  </button>
                </div>
                {error && (
                  <p className="ts-watch-notes-drawer__error" role="alert">
                    {error}
                  </p>
                )}
              </form>

              {notes.length === 0 ? (
                <div className="ts-watch-notes-drawer__empty">
                  <span aria-hidden>📝</span>
                  <p>{t('watch.notesEmpty')}</p>
                </div>
              ) : (
                <ul className="ts-watch-notes-drawer__list">
                  {notes.map((n) => (
                    <NoteItem
                      key={n.id}
                      note={n}
                      platform={platform}
                      onSeek={handleSeek}
                      onDelete={handleDelete}
                    />
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      </aside>
    </div>
  );

  // Move only the trigger when the desktop action row is hidden. The drawer
  // and composer stay mounted so layout changes preserve an unfinished draft.
  return (
    <>
      {toolbarSlot ? createPortal(trigger, toolbarSlot) : trigger}
      {mounted && createPortal(drawer, document.body)}
    </>
  );
}

function NoteItem({
  note,
  platform,
  onSeek,
  onDelete,
}: {
  note: NoteRow;
  platform: 'youtube' | 'twitch';
  onSeek: (seconds: number) => void;
  onDelete: (id: string) => void;
}) {
  const { t } = useI18n();
  const isOptimistic = note.id.startsWith('temp-');
  const canSeek = platform === 'youtube' && note.positionSeconds != null && !isOptimistic;

  return (
    <li className="ts-watch-notes-drawer__item">
      <div className="ts-watch-notes-drawer__item-rail" aria-hidden />
      <div className="ts-watch-notes-drawer__item-content">
        <div className="ts-watch-notes-drawer__item-head">
          {note.positionSeconds != null ? (
            canSeek ? (
              <button
                type="button"
                className="ts-watch-notes-drawer__time ts-watch-notes-drawer__time--seek"
                onClick={() => onSeek(note.positionSeconds!)}
                title={t('watch.notesSeekTo', { time: formatTimecode(note.positionSeconds) })}
              >
                {formatTimecode(note.positionSeconds)}
              </button>
            ) : (
              <span
                className="ts-watch-notes-drawer__time"
                title={t('watch.notesPlaybackTime')}
              >
                {formatTimecode(note.positionSeconds)}
              </span>
            )
          ) : (
            <span className="ts-watch-notes-drawer__time ts-watch-notes-drawer__time--live">
              {t('watch.notesLiveBadge')}
            </span>
          )}
          <LocalTime date={note.createdAt} mode="auto" />
          {!isOptimistic && (
            <button
              type="button"
              className="ts-watch-notes-drawer__delete"
              onClick={() => {
                // Irreversible, so ask first, as the notes board does.
                if (!window.confirm(t('notes.deleteConfirm'))) return;
                onDelete(note.id);
              }}
              aria-label={t('watch.notesDelete')}
              title={t('watch.notesDelete')}
            >
              ×
            </button>
          )}
        </div>
        <p className="ts-watch-notes-drawer__body-text">{note.body}</p>
      </div>
    </li>
  );
}

function NoteIcon({ size = 16 }: { size?: number }) {
  // Note with a folded corner and an add-plus. Drawn on the 24 grid at the
  // 1.8 stroke the other watch-action icons use, so it sits level with its
  // neighbours in the action row.
  //
  // The outline deliberately breaks at the top-left rather than tucking a
  // plus inside the note: at the 16px this renders at, an interior badge
  // collapses into a smudge. The previous icon had the same problem for a
  // different reason — it carried two ruled lines that stopped resolving
  // well below 20px.
  //
  // 16 is this drawing's floor, not a comfortable size for it — rasterised
  // at 14 the plus loses its centre and greys out. Don't render it smaller;
  // give it 18+ wherever there is room, as the drawer header does.
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      aria-hidden
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ display: 'inline-block', verticalAlign: '-3px' }}
    >
      <path d="M7 3.5v7M3.5 7h7" />
      <path d="M11.6 3.4H19a2 2 0 0 1 2 2V14l-7 7H5.4a2 2 0 0 1-2-2v-7.4" />
      <path d="M21 14h-5a2 2 0 0 0-2 2v5" />
    </svg>
  );
}
