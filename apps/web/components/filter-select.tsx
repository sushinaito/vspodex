'use client';

import { useEffect, useId, useRef, useState } from 'react';

export interface SelectOption {
  value: string;
  label: string;
  /** Right-aligned count, same slot the archive dropdown uses. */
  count?: number;
}

interface Props {
  /** Short uppercase label baked into the trigger, e.g. "Gen". */
  label: string;
  /**
   * Route-scoped modifier on the wrapper. Defaults to the channel directory's
   * `ts-cw-select`; /category passes its own so each route's stylesheet owns
   * its trigger sizing.
   */
  className?: string;
  value: string;
  /** Trigger reads as filtered when `value` differs from this. */
  defaultValue: string;
  options: readonly SelectOption[];
  onSelect: (value: string) => void;
  ariaLabel: string;
}

/**
 * Labelled-pill dropdown for the channel directory's generation and sort
 * controls, and the category directory's sort.
 *
 * Deliberately reuses the `ts-arc-filter*` classes rather than growing a
 * third dropdown stylesheet — the trigger half of that family (`__trigger`,
 * `__label`, `__value`, `__caret`) was already written for exactly this
 * shape and had no caller left. `ClipFilterSelect` isn't reused here because
 * it collapses every group behind one gear; surfacing Generation as its own
 * visible control is the point, and two gears side by side would say nothing.
 *
 * In-place state, not URL state: the directory filters 30-odd rows already in
 * the client, so a round-trip through the router would cost an RSC fetch to
 * re-render the same payload.
 */
export function FilterSelect({
  label,
  className = 'ts-cw-select',
  value,
  defaultValue,
  options,
  onSelect,
  ariaLabel,
}: Props) {
  const [open, setOpen] = useState(false);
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

  const current = options.find((o) => o.value === value) ?? options[0];
  const isFiltered = value !== defaultValue;

  return (
    <div className={`ts-arc-filter ${className}`} ref={wrapperRef}>
      <button
        type="button"
        className={`ts-arc-filter__trigger${isFiltered ? ' is-on' : ''}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listboxId}
        aria-label={ariaLabel}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="ts-arc-filter__label">{label}</span>
        <span className="ts-arc-filter__value">{current?.label}</span>
        <svg
          className="ts-arc-filter__caret"
          viewBox="0 0 12 8"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          aria-hidden
        >
          <path d="M1 1.5l5 5 5-5" />
        </svg>
      </button>

      {open && (
        <div className="ts-arc-filter__pop" role="presentation">
          <ul id={listboxId} role="listbox" className="ts-arc-filter__list">
            {options.map((opt) => {
              const isActive = opt.value === value;
              return (
                <li key={opt.value} role="presentation">
                  <button
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    className={`ts-arc-filter__row${isActive ? ' is-active' : ''}`}
                    onClick={() => {
                      setOpen(false);
                      onSelect(opt.value);
                    }}
                  >
                    <span className="ts-arc-filter__check" aria-hidden>
                      {isActive ? '✓' : ''}
                    </span>
                    <span className="ts-arc-filter__row-label">{opt.label}</span>
                    {opt.count != null && (
                      <span className="ts-arc-filter__row-count">{opt.count}</span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}
