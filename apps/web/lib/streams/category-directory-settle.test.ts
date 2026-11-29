// @vitest-environment node
// A D1 /category render that finds its cached totals stale answers at once and
// refills them in the background, after its body has ended. The ledger settles
// the render from the request's meter, so the refill's statements, which run
// one at a time, must all be in what it charges.
import { describe, expect, it, vi } from 'vitest';

vi.mock('@vercel/functions', () => ({ waitUntil: () => {} }));
// Every entry is stale: the cache answers with it and refills in the background.
vi.mock('next/cache', () => ({
  unstable_cache: (run: () => Promise<unknown>, keyParts: string[]) => async () => {
    void run().catch(() => {});
    return keyParts.includes('category-directory-live-v2') ? [] : { rows: [] };
  },
}));

import { NATIVE_SIMILARITY_THRESHOLD, NATIVE_TEXT_PROFILE_ID } from '@tsukimi/db/d1/native-identity';
import { chargeFor, SEARCH_CLASSES } from '@/cloudflare/search-budget';
import { withNativeWebResponse, type NativeUsageSettled, type NativeWebBinding } from '@/lib/db/native-web-context';
import { listCategoryDirectory } from './category-directory';

// Rows read per statement, after the D1 rehearsal's cold render: the mosaic
// is the game totals' third statement and about half the cost.
const ROWS = { games: 1_900, art: 10, mosaic: 128_000, types: 300, live: 50 };
type Kind = keyof typeof ROWS;
const kindOf = (sql: string): Kind => sql.includes('json_group_array(label)') ? 'games'
  : sql.includes('public__category_art') ? 'art' : sql.includes('WITH mapping') ? 'mosaic'
    : sql.includes('WITH live AS') ? 'live' : 'types';

/** The game totals' first statement waits until released; one art-less game feeds the mosaic. */
function fake() {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const reads: Kind[] = [];
  const statement = (sql: string): Record<string, unknown> => ({ sql, bind: () => statement(sql) });
  const binding = {
    prepare: (sql: string) => statement(sql),
    batch: async (statements: { sql: string }[]) => {
      const kind = kindOf(statements[0]!.sql);
      if (kind === 'games') await held;
      reads.push(kind);
      const results = kind === 'games' ? [{ key: 'apex', label: 'Apex', streams: 5, last_at: null, spellings: '["Apex"]' }] : [];
      return [{ success: true, results, meta: { rows_read: ROWS[kind], rows_written: 0, size_after: 0 } }];
    },
  } as unknown as NativeWebBinding;
  return { binding, release, reads };
}
const options = { namespace: 'category-settle-test', textProfile: NATIVE_TEXT_PROFILE_ID, similarityThreshold: NATIVE_SIMILARITY_THRESHOLD };

describe('a stale category refill on D1', () => {
  it('is charged for every statement it reads after the body has ended', async () => {
    const f = fake();
    const { reserve, floor } = SEARCH_CLASSES.category;
    let settled!: NativeUsageSettled;
    const response = await withNativeWebResponse(
      { binding: f.binding, ...options, search: { state: 'admitted', ceilingRows: 2 * reserve, retryAfterSeconds: 60 } },
      async () => Response.json(await listCategoryDirectory()), (_violation, _usage, wait) => { settled = wait; });
    // The page answered from the stale entries; the totals' first statement is still reading.
    expect(await response.json()).toEqual([]);
    expect(f.reads).not.toContain('games');
    const final = settled(25_000);
    f.release();
    const usage = await final;
    const total = ROWS.games + ROWS.art + ROWS.mosaic + ROWS.types + ROWS.live;
    expect(usage).toEqual({ rowsRead: total, statements: 5, pending: 0, unknown: 0 });
    expect(chargeFor(reserve, floor, usage)).toEqual({ charge: total, actual: total });
    expect([...f.reads].sort()).toEqual(['art', 'games', 'live', 'mosaic', 'types']);
  });
});
