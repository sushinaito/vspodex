import { describe, expect, it } from 'vitest';
import { pageWindow } from './pager-window';

describe('pageWindow (siblings 2, boundary 1)', () => {
  it('a single page is just that page', () => {
    expect(pageWindow(1, 1)).toEqual([1]);
  });

  it('a short range never gaps', () => {
    expect(pageWindow(1, 5)).toEqual([1, 2, 3, 4, 5]);
    expect(pageWindow(3, 5)).toEqual([1, 2, 3, 4, 5]);
    expect(pageWindow(5, 5)).toEqual([1, 2, 3, 4, 5]);
  });

  it('first page of a long range: leading run, gap, last', () => {
    expect(pageWindow(1, 103)).toEqual([1, 2, 3, 'gap', 103]);
  });

  it('middle page of a long range: both boundaries, both gaps', () => {
    expect(pageWindow(50, 103)).toEqual([1, 'gap', 48, 49, 50, 51, 52, 'gap', 103]);
  });

  it('last page of a long range: first, gap, trailing run', () => {
    expect(pageWindow(103, 103)).toEqual([1, 'gap', 101, 102, 103]);
  });

  it('a gap that would hide exactly one page renders the number instead', () => {
    // 4 of 8: siblings cover 2–6, boundary covers 1 and 8; only 7 is skipped.
    expect(pageWindow(4, 8)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    // 5 of 9: 2 and 8 are each a single skipped page.
    expect(pageWindow(5, 9)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    // 5 of 10: 2 is a single skip (rendered), 8–9 is a real gap.
    expect(pageWindow(5, 10)).toEqual([1, 2, 3, 4, 5, 6, 7, 'gap', 10]);
    // 6 of 10: 2–3 is a real gap, 9 is a single skip.
    expect(pageWindow(6, 10)).toEqual([1, 'gap', 4, 5, 6, 7, 8, 9, 10]);
  });

  it('clamps an out-of-range page into the range', () => {
    expect(pageWindow(0, 5)).toEqual([1, 2, 3, 4, 5]);
    expect(pageWindow(999, 103)).toEqual([1, 'gap', 101, 102, 103]);
    expect(pageWindow(7, 0)).toEqual([1]);
  });
});

describe('pageWindow with siblings 1 (narrow screens)', () => {
  it('keeps one page either side of the current one', () => {
    expect(pageWindow(50, 103, { siblings: 1 })).toEqual([1, 'gap', 49, 50, 51, 'gap', 103]);
  });

  it('first and last pages', () => {
    expect(pageWindow(1, 103, { siblings: 1 })).toEqual([1, 2, 'gap', 103]);
    expect(pageWindow(103, 103, { siblings: 1 })).toEqual([1, 'gap', 102, 103]);
  });

  it('still refuses a single-page gap', () => {
    // 3 of 6: siblings cover 2–4, boundary 1 and 6; only 5 is skipped.
    expect(pageWindow(3, 6, { siblings: 1 })).toEqual([1, 2, 3, 4, 5, 6]);
    // 4 of 8: 2 is a single skip, 6–7 is a real gap.
    expect(pageWindow(4, 8, { siblings: 1 })).toEqual([1, 2, 3, 4, 5, 'gap', 8]);
  });
});
