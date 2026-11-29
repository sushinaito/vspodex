'use client';

import { useEffect, useId, useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Icon } from '@/components/console/icon';

interface ClipFilterOption {
  value: string;
  label: string;
  /** Optional right-aligned count, same slot the archive filter uses. */
  count?: number;
}

interface ClipFilterGroup {
  key: string;
  label: string;
  options: readonly ClipFilterOption[];
  value: string;
  /**
   * URL mode: builds the href for an option, so filter changes are URL state
   * and every option is a real navigable link. Mutually exclusive with
   * `onSelect` — see the note on that field for when each applies.
   */
  hrefFor?: (value: string) => string;
  /**
   * In-place mode: the option becomes a plain button that mutates caller
   * state. The watch page needs this because a soft navigation there
   * re-renders the whole page tree and tears the live player's iframe out
   * mid-stream, so its clip filters run over an already-loaded list instead
   * of round-tripping through the URL.
   */
  onSelect?: (value: string) => void;
  /** The group counts as "filtered" when its value differs from this. */
  defaultValue: string;
}

interface Props {
  ariaLabel: string;
  /** Page-level controls expose the dimension beside its selected value. */
  label?: string;
  /**
   * One or more groups inside a single menu. The watch rail keeps its compact
   * combined gear; /clips uses separately labelled page-level controls.
   */
  groups: readonly ClipFilterGroup[];
}

/**
 * Dropdown for the clips filters, deliberately reusing the archive page's
 * `ts-arc-filter*` classes so the two surfaces look identical without a
 * second stylesheet.
 *
 * Same reasoning as ArchiveFilterSelect: a native <select> can't be styled
 * past the trigger, and each option stays a real <a> so cmd/middle-click
 * behave the way users expect.
 */
export function ClipFilterSelect({ ariaLabel, label, groups }: Props) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  const wrapperRef = useRef<HTMLDivElement>(null);
  const listboxId = useId();

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: MouseEvent) => {
      if (!wrapperRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const isFiltered = groups.some((g) => g.value !== g.defaultValue);
  // Summarise the current selection on the trigger so the collapsed state
  // still says what it is filtering by.
  const summary = groups
    .map((g) => g.options.find((o) => o.value === g.value)?.label)
    .filter(Boolean)
    .join(' · ');

  return (
    <div className="ts-arc-filter" ref={wrapperRef} aria-busy={pending} data-pending={pending ? '' : undefined}>
      <button
        type="button"
        className={label ? `ts-afb__trigger${isFiltered ? ' is-set' : ''}` : isFiltered ? 'ts-arc-filter__btn is-active' : 'ts-arc-filter__btn'}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listboxId}
        aria-label={label ? `${ariaLabel}: ${summary}` : ariaLabel}
        onClick={() => setOpen((v) => !v)}
      >
        {label ? <span className="ts-afb__trigger-key">{label}</span> : <Icon name="sliders" size={14} />}
        <span className={label ? 'ts-afb__trigger-value' : 'ts-clips__gear-value'}>{summary}</span>
        <svg width="12" height="8" viewBox="0 0 12 8" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
          <path d="M1 1.5l5 5 5-5" />
        </svg>
      </button>

      {open && (
        <div className="ts-arc-filter__pop" role="presentation">
          <ul id={listboxId} role="listbox" className="ts-arc-filter__list">
            {groups.map((group) => (
              <li key={group.key} role="presentation" className="ts-arc-filter__group">
                <div className="ts-arc-filter__group-label">{group.label}</div>
                {group.options.map((opt) => {
                  const isActive = opt.value === group.value;
                  const className = isActive
                    ? 'ts-arc-filter__row is-active'
                    : 'ts-arc-filter__row';
                  const body = (
                    <>
                      <span className="ts-arc-filter__check" aria-hidden>
                        {isActive ? '✓' : ''}
                      </span>
                      <span className="ts-arc-filter__row-label">{opt.label}</span>
                      {opt.count != null && (
                        <span className="ts-arc-filter__row-count">{opt.count}</span>
                      )}
                    </>
                  );

                  if (!group.hrefFor) {
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="option"
                        aria-selected={isActive}
                        className={className}
                        onClick={() => {
                          setOpen(false);
                          group.onSelect?.(opt.value);
                        }}
                      >
                        {body}
                      </button>
                    );
                  }

                  const href = group.hrefFor(opt.value);
                  return (
                    <a
                      key={opt.value}
                      role="option"
                      aria-selected={isActive}
                      href={href}
                      className={className}
                      onClick={(e) => {
                        // Let cmd/ctrl/middle-click fall through to the browser.
                        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                        e.preventDefault();
                        setOpen(false);
                        startTransition(() => router.push(href));
                      }}
                    >
                      {body}
                    </a>
                  );
                })}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
