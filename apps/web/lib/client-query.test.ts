import { describe, expect, it } from 'vitest';
import { createQueryCache } from './client-query';

describe('createQueryCache', () => {
  it('evicts the oldest entry at the cap', () => {
    const cache = createQueryCache<number>(2);
    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('c', 3);
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('b')).toBe(2);
    expect(cache.get('c')).toBe(3);
  });

  it('re-setting an existing key refreshes its recency', () => {
    const cache = createQueryCache<number>(2);
    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('a', 10); // 'a' is now the most recent; 'b' is the oldest
    cache.set('c', 3); // evicts 'b', not 'a'
    expect(cache.get('a')).toBe(10);
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('c')).toBe(3);
  });
});
