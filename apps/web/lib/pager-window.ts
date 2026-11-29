/**
 * Which page numbers a numbered pager shows.
 *
 * The rule, in full: the first `boundary` pages and the last `boundary` pages
 * are always visible, `siblings` pages either side of the current one are
 * visible, and everything skipped in between collapses into a `'gap'` — but
 * only when at least TWO pages are skipped. A gap that would hide exactly one
 * page renders that page number instead, because an ellipsis is wider than
 * the digit it replaces and tells the viewer less.
 *
 * Pure and deterministic so the server component can call it per render and
 * a test can pin the exact rows. No padding near the edges: on page 1 of 103
 * the row is `[1, 2, 3, …, 103]`, not a constant-width window — the row is
 * short when there is little to show and long only around the middle.
 */

export type PagerWindowEntry = number | 'gap';

export interface PagerWindowOptions {
  /** Pages kept either side of the current page. Default 2; 1 on phones. */
  siblings?: number;
  /** Pages kept at each end of the range. Default 1. */
  boundary?: number;
}

export function pageWindow(
  page: number,
  lastPage: number,
  { siblings = 2, boundary = 1 }: PagerWindowOptions = {},
): PagerWindowEntry[] {
  const last = Math.max(1, Math.floor(lastPage) || 1);
  const current = Math.min(last, Math.max(1, Math.floor(page) || 1));
  const keepSiblings = Math.max(0, Math.floor(siblings));
  const keepBoundary = Math.max(1, Math.floor(boundary));

  const kept = new Set<number>();
  for (let n = 1; n <= Math.min(keepBoundary, last); n++) kept.add(n);
  for (let n = Math.max(1, last - keepBoundary + 1); n <= last; n++) kept.add(n);
  for (let n = current - keepSiblings; n <= current + keepSiblings; n++) {
    if (n >= 1 && n <= last) kept.add(n);
  }

  const sorted = [...kept].sort((a, b) => a - b);
  const out: PagerWindowEntry[] = [];
  let prev: number | null = null;
  for (const n of sorted) {
    if (prev !== null) {
      const skipped = n - prev - 1;
      if (skipped === 1) out.push(prev + 1);
      else if (skipped > 1) out.push('gap');
    }
    out.push(n);
    prev = n;
  }
  return out;
}
