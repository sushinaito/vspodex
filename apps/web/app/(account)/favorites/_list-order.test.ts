import { describe, expect, it } from 'vitest';
import { moveRow, reinsertRow } from './_list-order';

const rows = ['a', 'b', 'c', 'd'].map((id) => ({ id }));
const ids = (list: { id: string }[]) => list.map((r) => r.id).join('');

describe('moveRow', () => {
  it('moves one step either way', () => {
    expect(ids(moveRow(rows, 'b', 0))).toBe('bacd');
    expect(ids(moveRow(rows, 'b', 2))).toBe('acbd');
  });

  it('moves onto a drop target position', () => {
    expect(ids(moveRow(rows, 'a', 3))).toBe('bcda');
    expect(ids(moveRow(rows, 'd', 1))).toBe('adbc');
  });

  it('returns the same array for no-ops', () => {
    expect(moveRow(rows, 'a', -1)).toBe(rows);
    expect(moveRow(rows, 'd', 4)).toBe(rows);
    expect(moveRow(rows, 'missing', 0)).toBe(rows);
  });
});

describe('reinsertRow', () => {
  it('puts a row back where it was', () => {
    expect(ids(reinsertRow(rows.filter((r) => r.id !== 'c'), { id: 'c' }, 2))).toBe('abcd');
  });

  it('clamps an index past the end after the list shrank', () => {
    expect(ids(reinsertRow([{ id: 'a' }], { id: 'd' }, 3))).toBe('ad');
  });

  it('never duplicates a row', () => {
    expect(reinsertRow(rows, { id: 'b' }, 0)).toBe(rows);
  });
});
