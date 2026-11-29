'use client';

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { QuickShareButton } from '@/components/quick-share-button';

const OpenReader = createContext<(() => void) | null>(null);
const InReader = createContext(false);

/**
 * The tile's title, as the control that opens the full post. CSS stretches it
 * over the tile, so the picture and text open the reader; the tile's links
 * (members, the X post, the stream) sit above it with their own destinations.
 * In the reader the same title is plain text.
 */
export function OpenPost({ children }: { children: ReactNode }) {
  const open = useContext(OpenReader);
  if (useContext(InReader)) return children;
  return (
    <button type="button" className="ts-md-post__open" aria-haspopup="dialog" onClick={() => open?.()}>
      {children}
    </button>
  );
}

/**
 * A "Latest" tile and its reader (owner, 2026-10-19): the full post over the
 * page, with the tile's text unclamped and every source. The reader renders the
 * tile's own server-rendered tree again, only while open, so the page carries
 * the post once. Supports `#item-<id>` deep links (auto-opens the matching post
 * reader and exposes a Share / Share on X bar inside the reader). The fragment
 * and the open reader stay in step: when it moves to another post this reader
 * closes, and closing the reader it names clears it.
 */
export function PostTile({
  itemId,
  className,
  title,
  closeLabel,
  tile,
  more,
}: {
  itemId?: string;
  className: string;
  title: string;
  closeLabel: string;
  tile: ReactNode;
  more: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const article = useRef<HTMLElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const closingForHash = useRef(false);
  const anchorId = itemId ? `item-${itemId}` : undefined;

  useEffect(() => {
    if (!anchorId) return;
    const syncHash = () => {
      if (window.location.hash === `#${anchorId}`) {
        setOpen(true);
        article.current?.scrollIntoView({ block: 'nearest' });
      } else if (dialog.current?.open) {
        // The fragment moved on (another post, or Back): only the reader it
        // names stays modal, so returning to this post shows it on top.
        closingForHash.current = true;
        dialog.current.close();
      }
    };
    syncHash();
    window.addEventListener('hashchange', syncHash);
    return () => window.removeEventListener('hashchange', syncHash);
  }, [anchorId]);

  useEffect(() => {
    if (open && dialog.current && !dialog.current.open) dialog.current.showModal();
  }, [open]);

  return (
    <OpenReader.Provider value={() => setOpen(true)}>
      <article ref={article} id={anchorId} className={className}>
        {tile}
      </article>
      <dialog
        ref={dialog}
        className="ts-md-reader"
        aria-label={title}
        // The page fills the dialog, so a click that lands on the dialog itself is on the backdrop.
        onClick={(event) => {
          if (event.target === event.currentTarget) event.currentTarget.close();
        }}
        onClose={() => {
          setOpen(false);
          if (closingForHash.current) {
            // The browser returns focus from a closed modal itself; another
            // reader may be taking over.
            closingForHash.current = false;
            return;
          }
          // Closed by the viewer: drop a fragment that still names this reader.
          if (anchorId && window.location.hash === `#${anchorId}`) {
            window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
          }
          article.current?.querySelector<HTMLElement>('.ts-md-post__open')?.focus();
        }}
      >
        {open ? (
          <>
            <button type="button" className="ts-md-reader__close" aria-label={closeLabel} onClick={() => dialog.current?.close()}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
            <div className="ts-md-reader__page">
              <InReader.Provider value>
                <div className={`${className} is-reader`}>{tile}</div>
              </InReader.Provider>
              <div className="ts-md-reader__more">
                {anchorId && (
                  <div className="ts-md-reader__share-bar">
                    <QuickShareButton title={title} hash={anchorId} variant="reader" showX />
                  </div>
                )}
                {more}
              </div>
            </div>
          </>
        ) : null}
      </dialog>
    </OpenReader.Provider>
  );
}
