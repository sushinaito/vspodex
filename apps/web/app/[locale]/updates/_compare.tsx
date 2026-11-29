'use client';

import { useRef, useState, type MouseEvent } from 'react';

type Side = 'before' | 'after';

/**
 * Before/after thumbnails that open in a popup instead of a new tab. The popup
 * flips between the two in place (buttons or ←/→) so the change is easy to
 * spot. Native <dialog>: Esc, focus containment and the backdrop come free.
 * The thumbnails stay real links, so middle-click / no-JS still open the file.
 */
export function UpdateCompare({
  srcs,
  labels,
  alt,
  closeLabel,
}: {
  srcs: Record<Side, string>;
  labels: Record<Side, string>;
  alt: string;
  closeLabel: string;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [side, setSide] = useState<Side>('before');

  const open = (e: MouseEvent, next: Side) => {
    // Let modified clicks keep their usual "open in new tab" behaviour.
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    setSide(next);
    dialogRef.current?.showModal();
  };

  return (
    <>
      <div className="ts-updates__compare">
        {(['before', 'after'] as const).map((s) => (
          <figure key={s}>
            <a href={srcs[s]} onClick={(e) => open(e, s)} aria-haspopup="dialog">
              {/* Pre-sized static WebP: next/image would add a per-view optimizer
                  render (Worker CPU) for no gain. */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={srcs[s]} alt={`${labels[s]}: ${alt}`} loading="lazy" decoding="async" />
            </a>
            <figcaption>{labels[s]}</figcaption>
          </figure>
        ))}
      </div>
      <dialog
        ref={dialogRef}
        className="ts-updates__lightbox"
        aria-label={alt}
        // A click on the backdrop lands on the <dialog> itself.
        onClick={(e) => { if (e.target === e.currentTarget) e.currentTarget.close(); }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft') setSide('before');
          if (e.key === 'ArrowRight') setSide('after');
        }}
      >
        <div className="ts-updates__lightbox-bar">
          <div className="ts-updates__lightbox-toggle" role="group">
            {(['before', 'after'] as const).map((s) => (
              <button key={s} type="button" aria-pressed={side === s} onClick={() => setSide(s)}>
                {labels[s]}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="ts-updates__lightbox-close"
            aria-label={closeLabel}
            onClick={() => dialogRef.current?.close()}
          >
            ×
          </button>
        </div>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={srcs[side]} alt={`${labels[side]}: ${alt}`} />
      </dialog>
    </>
  );
}
