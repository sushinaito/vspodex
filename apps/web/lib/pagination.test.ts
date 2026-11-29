import { describe, expect, it } from 'vitest';
import { pageCount, readPage } from './pagination';

describe('page navigation bounds', () => {
  it('rejects malformed offsets and bounds huge safe integers before SQL', () => {
    for (const value of [undefined, '', '-1', '0', '2.5', '3abc', 'Infinity', '1e100']) {
      expect(readPage(value)).toBe(1);
    }
    expect(readPage('873')).toBe(873);
    expect(readPage('999999')).toBe(10_000);
  });

  it('exposes the entire catalogue, including beyond the old 500-page cap', () => {
    expect(pageCount(12_289, 24)).toBe(513);
    expect(readPage('513')).toBe(513);
    expect(pageCount(0, 24)).toBe(1);
    expect(pageCount(48, 24)).toBe(2);
    expect(pageCount(49, 24)).toBe(3);
  });
});
