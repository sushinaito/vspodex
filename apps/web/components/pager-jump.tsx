'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition, type FormEvent } from 'react';

/**
 * The "go to page N" form inside `<CollectionPager>`.
 *
 * The only interactive piece of the pager, so the only piece on the client
 * boundary. Everything it receives is a plain serializable value — the server
 * derives `pathname` and `params` from the page's own href builder (minus the
 * `page` key) and this component puts `page` back for whatever number the
 * viewer types. That keeps the URL grammar in exactly one place (the server's
 * `pageHref`) instead of re-implementing "page 1 has no ?page=" here.
 *
 * `useTransition` for the same reason `<ArchiveFilterBar>` uses it: without
 * it the whole page would blank while the server render is in flight.
 * `aria-busy` while pending lets the row read as "working" without a spinner.
 * Nothing is `disabled` while pending: disabling the focused input would
 * drop keyboard focus to `<body>`, and the remount under `key={page}` never
 * hands it back. The input goes read-only and the submit guard below makes
 * a second Enter a no-op instead.
 */
export interface PagerJumpProps {
  /** Public pathname of the list — `/streams`, `/history`, `/search`… */
  pathname: string;
  /** Every query param except `page`, in the order the server emits them. */
  params: Record<string, string>;
  pageParam?: string;
  onPageChange?: (n: number) => void;
  page: number;
  lastPage: number;
  /** Visible text before the input ("Go to"). */
  label: string;
  /** `aria-label` of the number input ("Jump to page"). */
  aria: string;
  /** Submit button text ("Go"). */
  go: string;
}

function hrefForPage(pathname: string, params: Record<string, string>, n: number, pageParam = 'page'): string {
  const sp = new URLSearchParams(params);
  sp.delete(pageParam);
  if (n > 1) sp.set(pageParam, String(n));
  const qs = sp.toString();
  return qs ? `${pathname}?${qs}` : pathname;
}

export function PagerJump({ pathname, params, pageParam = 'page', onPageChange, page, lastPage, label, aria, go }: PagerJumpProps) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  // Seeded once per mount. The server passes `key={page}`, so a navigation
  // remounts the form and the box never shows the page you came FROM — no
  // effect needed to sync it.
  const [value, setValue] = useState(String(page));

  const onSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (pending) return;
    const parsed = Number(value.trim());
    if (!value.trim() || !Number.isSafeInteger(parsed)) {
      setValue(String(page));
      return;
    }
    const n = Math.min(Math.max(1, lastPage), Math.max(1, parsed));
    if (n === page) {
      setValue(String(page));
      return;
    }
    setValue(String(n));
    startTransition(() => {
      if (onPageChange) onPageChange(n);
      else router.push(hrefForPage(pathname, params, n, pageParam));
    });
  };

  return (
    <form className="ts-coll-pager__jump" onSubmit={onSubmit} aria-busy={pending || undefined}>
      <label className="ts-coll-pager__jump-label">
        <span>{label}</span>
        <input
          className="ts-coll-pager__jump-input"
          type="number"
          inputMode="numeric"
          min={1}
          max={lastPage}
          step={1}
          value={value}
          onChange={(e) => setValue(e.currentTarget.value)}
          aria-label={aria}
          readOnly={pending}
        />
      </label>
      <span className="ts-coll-pager__jump-of" aria-hidden>
        / {lastPage}
      </span>
      <button
        type="submit"
        className="ts-coll-pager__btn is-go"
        aria-disabled={pending || undefined}
      >
        {go}
      </button>
    </form>
  );
}
