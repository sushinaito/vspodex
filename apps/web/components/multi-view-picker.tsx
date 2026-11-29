'use client';

import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent } from 'react';
import { measurePaneLayout, paneDropEdge, paneDropMode, paneStyle, type PaneDropZone, type PaneLayout } from '@/lib/multi-view-layout';
import { MultiViewDropHint, type PaneDropLabels } from './multi-view-drop-hint';
import { avatarAt } from '@/lib/img';
import { hasActiveFocusTrap, useFocusTrap } from '@/components/use-focus-trap';
import {
  slotGridArea,
  type MvItemKind,
  type MvSelectionItem,
} from '@/lib/multi-view';

/**
 * One picker behind both multi-view entry points.
 *
 * The two rails used to be separate components that had drifted apart in
 * every dimension a viewer can perceive: four words for two concepts
 * (主視角/主畫面, 影像/加入畫面), two budget maths (`4 / 9` counting the main
 * window vs `0 / 8` not counting it), and two reordering gestures (↑↓
 * arrows here, click-one-then-another there) neither of which showed where
 * a tile would actually land.
 *
 * What replaces them is the board itself. `tiles` is the layout in slot
 * order — slot 0 is the main window — laid out with the same
 * {@link slotGridArea} table the live grid uses, so the preview is the
 * default home geometry. On the watch page, `layout` supplies the live split
 * tree instead and drops call `onSplit`. Name clicks can still exchange a
 * window with slot 0 without affecting its audio.
 *
 * The two entry points differ only in what they feed it:
 *   - home rail   → the members of ONE event; confirming navigates to the
 *                   main window's watch page with a `?mv=` link.
 *   - watch rail  → everything live right now; edits apply immediately,
 *                   because the result is on screen behind the panel.
 */

export interface PickerCandidate {
  /** `stream.id` (roster) or `external_stream.id` (guest temp page). */
  id: string;
  displayName: string;
  avatarUrl: string | null;
  title: string;
  thumbnailUrl: string | null;
  concurrentViewers: number | null;
  isExternal: boolean;
  /** Added by the viewer from a pasted link (watch rail only). */
  isLink?: boolean;
  /** The stream the viewer is already watching (watch rail only). */
  isCurrent?: boolean;
  /** An external guest on other members' live streams (their names). */
  guestOf?: string[];
  /** False when we cannot build a chat embed (Twitch without a login). */
  chatAvailable?: boolean;
}

export interface MultiViewPickerLabels {
  title: string;
  scope: string;
  boardHeading: string;
  boardHint: string;
  budget: string;
  budgetRemaining: string;
  budgetFull: string;
  listHeading: string;
  mainWindow: string;
  screen: string;
  screenOn: string;
  chat: string;
  chatOn: string;
  /** Nouns for the board's slot captions — the buttons are verbs. */
  screenNoun: string;
  chatNoun: string;
  guest: string;
  /** Tag for a guest found on another member's stream. */
  guestOf?: (names: string[]) => string;
  /** Divider above the guests found on other members' streams. */
  guestsElsewhere?: string;
  /** Tag for viewer-added link sources; required only where they can appear. */
  link?: string;
  watching: string;
  remove: string;
  close: string;
  dragHint: string;
  promote: string;
  promoteBlocked: string;
  empty: string;
  emptyHero: string;
  noSources: string;
  chatUnavailable: string;
  viewers: (n: number) => string;
}

interface Props {
  labels: MultiViewPickerLabels;
  candidates: PickerCandidate[];
  /** Layout in slot order. `tiles[0]` is the main window. */
  tiles: MvSelectionItem[];
  limit: number;
  /** Watch preview uses the same split tree as its mounted players. */
  layout?: PaneLayout;
  dropLabels?: PaneDropLabels;
  onSplit?: (source: MvSelectionItem, target: MvSelectionItem, edge: PaneDropZone) => void;
  /**
   * Tile keys that may occupy slot 0. On the home rail a chat tile cannot:
   * the main window decides which watch page opens, and chat is not a page.
   * On the watch rail the main window is purely visual, so anything may.
   */
  canLead: (item: MvSelectionItem) => boolean;
  /** Tiles the viewer may not remove (the stream this page is playing). */
  canRemove: (item: MvSelectionItem) => boolean;
  onChange: (tiles: MvSelectionItem[]) => void;
  onClose: () => void;
  /** Rendered in the footer. Omitted on the watch rail, which applies live. */
  footer?: React.ReactNode;
  /** Optional blurb under the header — the home rail shows the event's. */
  description?: string | null;
  /**
   * Banner under the budget meter. The watch rail uses it to offer the
   * previous layout back: a stored layout is deliberately NOT auto-mounted,
   * because restoring several platform iframes at once can freeze the tab
   * before the viewer has asked for any of them.
   */
  notice?: React.ReactNode;
  /**
   * Rendered under the source-list heading. The watch rail puts its
   * add-by-link field here, next to the sources it supplements.
   */
  listTools?: React.ReactNode;
  variant: 'modal' | 'dock';
}

const keyOf = (item: MvSelectionItem) => `${item.kind}:${item.candidateId}`;

export function MultiViewPicker({
  labels,
  candidates,
  tiles,
  limit,
  layout,
  dropLabels,
  onSplit,
  canLead,
  canRemove,
  onChange,
  onClose,
  footer,
  notice,
  listTools,
  description,
  variant,
}: Props) {
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const [dragEdge, setDragEdge] = useState<PaneDropZone>('top');
  const [dragOver, setDragOver] = useState<number | null>(null);
  const dragFromRef = useRef<number | null>(null);
  const dialogRef = useFocusTrap<HTMLDivElement>(variant === 'modal', { onEscape: onClose });

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !hasActiveFocusTrap()) onCloseRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const byId = useMemo(() => new Map(candidates.map((c) => [c.id, c])), [candidates]);
  const count = tiles.length;
  const full = count >= limit;
  // Guests found on other members' streams sit in their own group at the end.
  const listed = useMemo(() => [
    ...candidates.filter((c) => !c.guestOf?.length),
    ...candidates.filter((c) => c.guestOf?.length),
  ], [candidates]);
  const firstElsewhere = listed.find((c) => c.guestOf?.length);

  const has = useCallback(
    (kind: MvItemKind, id: string) => tiles.some((t) => t.kind === kind && t.candidateId === id),
    [tiles],
  );

  /** Keep a tile that can actually lead in slot 0 after an add or remove. */
  const settle = useCallback(
    (next: MvSelectionItem[]) => {
      if (next.length === 0 || canLead(next[0]!)) return next;
      const i = next.findIndex((t) => canLead(t));
      if (i < 0) return next;
      const out = [...next];
      out[0] = next[i]!;
      out[i] = next[0]!;
      return out;
    },
    [canLead],
  );

  const toggle = useCallback(
    (kind: MvItemKind, id: string) => {
      const at = tiles.findIndex((t) => t.kind === kind && t.candidateId === id);
      if (at >= 0) {
        const item = tiles[at]!;
        if (!canRemove(item)) return;
        onChange(settle(tiles.filter((_, i) => i !== at)));
        return;
      }
      if (tiles.length >= limit) return;
      onChange(settle([...tiles, { kind, candidateId: id }]));
    },
    [tiles, limit, canRemove, onChange, settle],
  );

  const swapAllowed = useCallback(
    (i: number, j: number) => {
      const a = tiles[i];
      const b = tiles[j];
      if (!a || !b || i === j) return false;
      if (i === 0 && !canLead(b)) return false;
      if (j === 0 && !canLead(a)) return false;
      return true;
    },
    [tiles, canLead],
  );

  const swap = useCallback(
    (i: number, j: number) => {
      if (!swapAllowed(i, j)) return;
      const next = [...tiles];
      next[i] = tiles[j]!;
      next[j] = tiles[i]!;
      onChange(next);
    },
    [tiles, swapAllowed, onChange],
  );

  const endDrag = useCallback(() => {
    dragFromRef.current = null;
    setDragFrom(null);
    setDragOver(null);
  }, []);

  const boardCount = count;
  const geometry = layout ? measurePaneLayout(layout, 4).tiles : null;
  const hasLead = count > 0 && canLead(tiles[0]!);

  return (
    <div
      className={`ts-mvp ts-mvp--${variant}`}
      ref={dialogRef}
      role="dialog"
      aria-modal={variant === 'modal'}
      aria-label={labels.title}
    >
      <header className="ts-mvp__head">
        <div className="ts-mvp__headtext">
          <h2>{labels.title}</h2>
          <span className="ts-mvp__scope">{labels.scope}</span>
        </div>
        <button type="button" className="ts-mvp__close" aria-label={labels.close} onClick={onClose}>
          <CloseIcon />
        </button>
      </header>

      {description && <p className="ts-mvp__desc">{description}</p>}

      <div className="ts-mvp__budget">
        <span className="ts-mvp__count">{labels.budget}</span>
        <span className="ts-mvp__pips" aria-hidden>
          {Array.from({ length: limit }, (_, i) => (
            <span
              key={i}
              className={`ts-mvp__pip${
                i < count ? (i === 0 && hasLead ? ' is-hero' : ' is-on') : ''
              }`}
            />
          ))}
        </span>
        <span className={`ts-mvp__note${full ? ' is-full' : ''}`}>
          {full ? labels.budgetFull : labels.budgetRemaining}
        </span>
      </div>

      {notice && <div className="ts-mvp__notice">{notice}</div>}

      <section className="ts-mvp__board">
        <div className="ts-mvp__boardhead">
          <h3>{labels.boardHeading}</h3>
          <p>{labels.boardHint}</p>
        </div>
        <div className={`ts-mvp__grid${geometry ? ' ts-mvp__grid--panes' : ''}`} data-tiles={boardCount || 1}>
          {count === 0 && <p className="ts-mvp__boardempty">{labels.empty}</p>}
          {tiles.map((item, i) => {
            const c = byId.get(item.candidateId);
            if (!c) return null;
            const key = keyOf(item);
            const isHero = hasLead && i === 0;
            const isChat = item.kind === 'chat';
            const over = dragOver === i && dragFrom !== null && dragFrom !== i;
            const ok = over && (!!onSplit || swapAllowed(dragFrom!, i));
            const promotable = !isHero && canLead(item);
            const thumb = isChat ? null : c.thumbnailUrl;
            return (
              <div
                key={key}
                className={`ts-mvp__cell${isHero ? ' is-hero' : ''}${
                  dragFrom === i ? ' is-dragging' : ''
                }${ok ? ' is-drop' : ''}${over && !ok ? ' is-nodrop' : ''}`}
                style={geometry?.[key] ? paneStyle(geometry[key]) : { gridArea: slotGridArea(i, boardCount) }}
                draggable
                title={labels.dragHint}
                onDragStart={(e: ReactDragEvent<HTMLDivElement>) => {
                  e.dataTransfer.effectAllowed = 'move';
                  try {
                    e.dataTransfer.setData('text/plain', String(i));
                  } catch {
                    // Safari refuses setData in some contexts; the ref covers us.
                  }
                  dragFromRef.current = i;
                  setDragFrom(i);
                }}
                onDragEnd={endDrag}
                onDragOver={(e: ReactDragEvent<HTMLDivElement>) => {
                  if (dragFromRef.current === null) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = onSplit || swapAllowed(dragFromRef.current, i) ? 'move' : 'none';
                  setDragOver((prev) => (prev === i ? prev : i));
                  setDragEdge(paneDropEdge(e.clientX, e.clientY, e.currentTarget.getBoundingClientRect()));
                }}
                onDragLeave={() => setDragOver((prev) => (prev === i ? null : prev))}
                onDrop={(e: ReactDragEvent<HTMLDivElement>) => {
                  e.preventDefault();
                  const raw = e.dataTransfer.getData('text/plain');
                  const from = raw === '' ? dragFromRef.current : Number(raw);
                  if (from !== null && Number.isInteger(from) && from !== i && tiles[from]) {
                    const rect = e.currentTarget.getBoundingClientRect();
                    if (onSplit) onSplit(tiles[from]!, item, paneDropEdge(e.clientX, e.clientY, rect));
                    else swap(from, i);
                  }
                  endDrag();
                }}
              >
                {onSplit && layout && dropLabels && dragFrom !== null && dragFrom !== i ? (
                  <MultiViewDropHint edge={over ? dragEdge : null} swap={paneDropMode(layout, key, dragEdge) === 'swap'} labels={dropLabels} />
                ) : null}
                <span className={`ts-mvp__art${isChat ? ' is-chat' : ''}`}>
                  {isChat ? (
                    <ChatIcon />
                  ) : (
                    thumb && (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={thumb} alt="" loading="lazy" referrerPolicy="no-referrer" />
                    )
                  )}
                </span>
                <button
                  type="button"
                  className="ts-mvp__cap"
                  aria-disabled={!promotable}
                  title={promotable ? labels.promote : labels.promoteBlocked}
                  onClick={() => promotable && swap(0, i)}
                  onKeyDown={(e) => {
                    // Drag is unreachable without a pointer; arrows are the
                    // keyboard path to the same exchange.
                    if (e.key === 'ArrowLeft') {
                      e.preventDefault();
                      swap(i, i - 1);
                    } else if (e.key === 'ArrowRight') {
                      e.preventDefault();
                      swap(i, i + 1);
                    }
                  }}
                >
                  <span className="ts-mvp__grip" aria-hidden>
                    <GripIcon />
                  </span>
                  <span className="ts-mvp__captext">
                    <span className="ts-mvp__slot">
                      {isHero ? labels.mainWindow : isChat ? labels.chatNoun : labels.screenNoun}
                    </span>
                    <span className="ts-mvp__cellname">{c.displayName}</span>
                  </span>
                </button>
                {canRemove(item) && (
                  <button
                    type="button"
                    className="ts-mvp__cellx"
                    aria-label={labels.remove}
                    title={labels.remove}
                    onClick={() => toggle(item.kind, item.candidateId)}
                  >
                    <CloseIcon />
                  </button>
                )}
              </div>
            );
          })}
        </div>
        {count > 0 && !hasLead && <p className="ts-mvp__nohero">{labels.emptyHero}</p>}
      </section>

      <div className="ts-mvp__listhead">
        <h3>{labels.listHeading}</h3>
      </div>
      {listTools}
      {candidates.every((c) => c.isCurrent) && (
        <p className="ts-mvp__nosources">{labels.noSources}</p>
      )}
      <ul className="ts-mvp__list">
        {listed.map((c) => {
          const sOn = has('stream', c.id);
          const cOn = has('chat', c.id);
          const isHero = hasLead && tiles[0]!.kind === 'stream' && tiles[0]!.candidateId === c.id;
          const chatOk = c.chatAvailable !== false;
          const src = avatarAt(c.avatarUrl, 64);
          const streamLocked = c.isCurrent === true;
          const elsewhere = !!c.guestOf?.length && !!labels.guestOf;
          return (
            <Fragment key={c.id}>
            {c === firstElsewhere && labels.guestsElsewhere && (
              <li className="ts-mvp__divider" role="presentation">{labels.guestsElsewhere}</li>
            )}
            <li>
              <div className={`ts-mvp__row${isHero ? ' is-hero' : ''}${elsewhere ? ' is-elsewhere' : ''}`}>
                <span className="ts-mvp__av" aria-hidden>
                  {src ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={src} alt="" width={34} height={34} loading="lazy" referrerPolicy="no-referrer" />
                  ) : (
                    c.displayName.slice(0, 1)
                  )}
                </span>
                <span className="ts-mvp__who">
                  <span className="ts-mvp__whotop">
                    <span className="ts-mvp__name">{c.displayName}</span>
                    {isHero && <span className="ts-mvp__tag ts-mvp__tag--hero">{labels.mainWindow}</span>}
                    {c.isCurrent && <span className="ts-mvp__tag ts-mvp__tag--here">{labels.watching}</span>}
                    {c.isLink && labels.link ? (
                      <span className="ts-mvp__tag ts-mvp__tag--guest">{labels.link}</span>
                    ) : elsewhere ? (
                      <span className="ts-mvp__tag ts-mvp__tag--elsewhere" title={labels.guestOf!(c.guestOf!)}>
                        <LinkedIcon />{labels.guestOf!(c.guestOf!)}
                      </span>
                    ) : (
                      c.isExternal && <span className="ts-mvp__tag ts-mvp__tag--guest">{labels.guest}</span>
                    )}
                  </span>
                  <span className="ts-mvp__title">{c.title}</span>
                </span>
                {c.concurrentViewers != null && (
                  <span className="ts-mvp__viewers" data-viewer-count>{labels.viewers(c.concurrentViewers)}</span>
                )}
                <span className="ts-mvp__acts">
                  <button
                    type="button"
                    className={`ts-mvp__btn${sOn ? ' is-on' : ''}`}
                    aria-pressed={sOn}
                    disabled={streamLocked || (!sOn && full)}
                    onClick={() => toggle('stream', c.id)}
                  >
                    <ScreenIcon />
                    <span>{sOn ? labels.screenOn : labels.screen}</span>
                  </button>
                  <button
                    type="button"
                    className={`ts-mvp__btn${cOn ? ' is-on' : ''}`}
                    aria-pressed={cOn}
                    disabled={!chatOk || (!cOn && full)}
                    title={chatOk ? undefined : labels.chatUnavailable}
                    onClick={() => toggle('chat', c.id)}
                  >
                    <ChatIcon />
                    <span>{cOn ? labels.chatOn : labels.chat}</span>
                  </button>
                </span>
              </div>
            </li>
            </Fragment>
          );
        })}
      </ul>

      {footer && <footer className="ts-mvp__foot">{footer}</footer>}
    </div>
  );
}

function CloseIcon() {
  return (
    <svg viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" aria-hidden>
      <path d="M1 1l10 10M11 1L1 11" />
    </svg>
  );
}

function ChatIcon() {
  return (
    <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M21 11.5a8.4 8.4 0 0 1-9 8.4 9.9 9.9 0 0 1-2.8-.4L3 21l1.5-4.6A8.1 8.1 0 0 1 3 11.5 8.4 8.4 0 0 1 12 3a8.4 8.4 0 0 1 9 8.5z" />
    </svg>
  );
}

/** Two linked rings: this guest is appearing on another member's stream. */
function LinkedIcon() {
  return (
    <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden>
      <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" />
      <path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" />
    </svg>
  );
}

function ScreenIcon() {
  return (
    <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden>
      <rect x="2" y="4" width="20" height="16" rx="2" />
      <path d="M10 9.5l5 2.5-5 2.5z" fill="currentColor" stroke="none" />
    </svg>
  );
}

function GripIcon() {
  return (
    <svg viewBox="0 0 8 13" width="8" height="13" fill="currentColor" aria-hidden>
      <circle cx="1.6" cy="1.6" r="1.3" />
      <circle cx="6.4" cy="1.6" r="1.3" />
      <circle cx="1.6" cy="6.5" r="1.3" />
      <circle cx="6.4" cy="6.5" r="1.3" />
      <circle cx="1.6" cy="11.4" r="1.3" />
      <circle cx="6.4" cy="11.4" r="1.3" />
    </svg>
  );
}
