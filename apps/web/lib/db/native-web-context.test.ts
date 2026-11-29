// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { NATIVE_SIMILARITY_THRESHOLD, NATIVE_TEXT_PROFILE_ID } from '@tsukimi/db/d1/native-identity';
import {
  assertNativeSearchAdmitted,
  currentNativeWebContext,
  nativeWebUsage,
  withNativeWebResponse,
  withNativeWebStorage,
  withholdNativeResponse,
  type NativeSearchAdmission,
  type NativeUsage,
  type NativeWebBinding,
} from './native-web-context';
import { isSearchBusyError } from '@/lib/search/budget-error';

// SQL text drives the fake: `rows:N` reports N rows read, `nometa` omits the
// receipt meta, `reject` fails, `slow:N` resolves only when released.
interface Fake { binding: NativeWebBinding; calls: string[]; results: Map<string, unknown>; release: () => void }
function fake(): Fake {
  const calls: string[] = [];
  const results = new Map<string, unknown>();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const receipt = (sql: string) => {
    if (!results.has(sql)) {
      const rows = Number(sql.match(/rows:(\d+)/)?.[1] ?? 0);
      results.set(sql, { success: true, results: [{ sql }], meta: sql.includes('nometa') ? undefined : { rows_read: rows, rows_written: 0 } });
    }
    return results.get(sql);
  };
  const statement = (sql: string): Record<string, unknown> => ({
    sql,
    bind: () => statement(sql),
    all: async () => { calls.push('all:' + sql); if (sql.includes('reject')) throw Error('rejected'); return receipt(sql); },
    run: async () => { calls.push('run:' + sql); return receipt(sql); },
    first: async () => { calls.push('first:' + sql); return { sql }; },
    raw: async () => { calls.push('raw:' + sql); return [[sql]]; },
  });
  const binding = {
    prepare: (sql: string) => statement(sql),
    batch: async (statements: { sql: string }[]) => {
      calls.push('batch:' + statements.length);
      if (statements.some((s) => s.sql.includes('reject'))) throw Error('rejected');
      if (statements.some((s) => s.sql.includes('slow'))) await gate;
      const key = statements.map((s) => s.sql).join('|');
      if (!results.has(key)) results.set(key, statements.map((s) => receipt(s.sql)));
      return results.get(key);
    },
  } as unknown as NativeWebBinding;
  return { binding, calls, results, release };
}
const options = { namespace: 'native-web-context-test', textProfile: NATIVE_TEXT_PROFILE_ID, similarityThreshold: NATIVE_SIMILARITY_THRESHOLD };
const admission = (state: NativeSearchAdmission['state'], ceilingRows = 1_000_000): NativeSearchAdmission =>
  ({ state, ceilingRows, retryAfterSeconds: 42 });
const scoped = <T>(f: Fake, search: NativeSearchAdmission | undefined, run: (b: NativeWebBinding) => Promise<T>) =>
  withNativeWebStorage({ binding: f.binding, ...options, ...(search ? { search } : {}) }, () => run(currentNativeWebContext()!.binding));

describe('per-request D1 meter', () => {
  it('sums batch, all and run receipts and counts first, raw, missing meta and failures as unknown', async () => {
    const f = fake();
    const usage = await scoped(f, admission('admitted'), async (b) => {
      await b.batch([b.prepare('rows:5'), b.prepare('rows:7')]);
      await b.prepare('rows:3 a').bind(1).all();
      await b.prepare('rows:2 b').run();
      await b.prepare('rows:100 c').first();
      await b.prepare('rows:100 d').raw();
      await b.batch([b.prepare('nometa rows:9')]);
      await b.prepare('nometa e').all();
      await expect(b.batch([b.prepare('reject'), b.prepare('rows:4')])).rejects.toThrow('rejected');
      await expect(b.prepare('reject f').all()).rejects.toThrow('rejected');
      return nativeWebUsage();
    });
    expect(usage).toEqual({ rowsRead: 17, statements: 11, pending: 0, unknown: 7 } satisfies NativeUsage);
  });

  it('returns exactly what the unwrapped binding returns', async () => {
    const f = fake();
    const direct = await f.binding.batch([f.binding.prepare('rows:5'), f.binding.prepare('rows:7')]);
    const wrapped = await scoped(f, admission('admitted'), (b) => b.batch([b.prepare('rows:5'), b.prepare('rows:7')]));
    expect(wrapped).toBe(direct);
    const all = await scoped(f, admission('admitted'), (b) => b.prepare('rows:3').all());
    expect(all).toBe(f.results.get('rows:3'));
  });
});

describe('response root', () => {
  const response = (f: Fake, search: unknown, run: () => Promise<Response>, onEnd?: Parameters<typeof withNativeWebResponse>[2]) =>
    withNativeWebResponse({ binding: f.binding, ...options, search } as Parameters<typeof withNativeWebResponse>[0], run, onEnd);

  it.each([undefined, null, {}, { state: 'open', ceilingRows: 1, retryAfterSeconds: 1 },
    { state: 'admitted', ceilingRows: -1, retryAfterSeconds: 1 }, { state: 'admitted', ceilingRows: 1.5, retryAfterSeconds: 1 },
    { state: 'admitted', ceilingRows: 1, retryAfterSeconds: Number.NaN }])
  ('refuses a request without a valid search admission (%j)', async (search) => {
    const f = fake();
    let served = 0;
    await expect(response(f, search, async () => { served++; return new Response('x'); })).rejects.toThrow(/admission/);
    expect(served).toBe(0);
    expect(f.calls).toEqual([]);
  });

  it('reports usage when the body ends and waits for statements still pending', async () => {
    const f = fake();
    const ends: { violation: Error | undefined; usage: NativeUsage; settled: (timeoutMs?: number) => Promise<NativeUsage> }[] = [];
    const result = await response(f, admission('admitted'), async () => {
      const b = currentNativeWebContext()!.binding;
      await b.batch([b.prepare('rows:11')]);
      const text = new TextEncoder();
      return new Response(new ReadableStream({
        async start(controller) {
          controller.enqueue(text.encode('a'));
          await b.prepare('rows:4').all();
          void b.batch([b.prepare('slow rows:6')]);
          controller.close();
        },
      }));
    }, (violation, usage, settled) => { ends.push({ violation, usage, settled }); });
    expect(await result.text()).toBe('a');
    expect(ends).toHaveLength(1);
    expect(ends[0]!.violation).toBeUndefined();
    expect(ends[0]!.usage).toEqual({ rowsRead: 15, statements: 3, pending: 1, unknown: 0 });
    expect(await ends[0]!.settled(10)).toEqual({ rowsRead: 15, statements: 3, pending: 1, unknown: 0 });
    const later = ends[0]!.settled(5000);
    f.release();
    expect(await later).toEqual({ rowsRead: 21, statements: 3, pending: 0, unknown: 0 });
  });

  // PR #1372 round 1. Failure mode: a statement refused after the response
  // started (the ceiling reached by a read held until the shell streamed, or
  // a search in an exempt scope) leaves an error or busy body under a 200,
  // and nothing tells the Worker. Expected: the body end reports `refused`,
  // whatever the admission state, and only when a refusal happened.
  it('reports at the body end whether the request refused a statement', async () => {
    const outcome = async (search: NativeSearchAdmission, gates: boolean[]) => {
      const f = fake();
      const ends: unknown[][] = [];
      const result = await response(f, search, async () => {
        const b = currentNativeWebContext()!.binding;
        await b.batch([b.prepare('rows:10')]);
        const text = new TextEncoder();
        return new Response(new ReadableStream({
          async start(controller) {
            controller.enqueue(text.encode('shell;'));
            // What Next does with a render error once the shell has gone out:
            // the error is written into the same 200 body.
            try { for (const isSearch of gates) assertNativeSearchAdmitted(isSearch); controller.enqueue(text.encode('wall;')); }
            catch (error) { controller.enqueue(text.encode(isSearchBusyError(error) ? 'busy;' : 'error;')); }
            controller.close();
          },
        }));
      }, (...args) => { ends.push(args); });
      const body = await result.text();
      expect(ends).toHaveLength(1);
      return { body, refused: ends[0]![3] };
    };
    expect(await outcome(admission('admitted', 10), [true])).toEqual({ body: 'shell;busy;', refused: true });
    expect(await outcome(admission('admitted', 11), [true, true])).toEqual({ body: 'shell;wall;', refused: false });
    expect(await outcome(admission('exempt'), [false, true])).toEqual({ body: 'shell;busy;', refused: true });
    expect(await outcome(admission('exempt'), [false])).toEqual({ body: 'shell;wall;', refused: false });
    expect(await outcome(admission('denied'), [false])).toEqual({ body: 'shell;busy;', refused: true });
  });

  // PR #1428 round 3. Failure mode: a page renders a degraded fallback because
  // a dependency outside APP_DB failed (NEWS_DB on a cold isolate), and the
  // response cache shares that 200 for its whole TTL. Expected: the page can
  // withhold its own response, reported at the body end like a refusal; outside
  // a native scope the call does nothing.
  it('lets a page withhold a degraded response from the shared cache', async () => {
    const f = fake();
    const ends: unknown[][] = [];
    const result = await response(f, admission('exempt'), async () => {
      withholdNativeResponse();
      return new Response('fallback');
    }, (...args) => { ends.push(args); });
    expect(await result.text()).toBe('fallback');
    expect(ends[0]![3]).toBe(true);
    expect(() => withholdNativeResponse()).not.toThrow();
  });
});

describe('search admission gate', () => {
  const busy = (error: unknown) => isSearchBusyError(error) && (error as { retryAfterSeconds: number }).retryAfterSeconds === 42;

  it('refuses every read in a denied scope without calling the binding', async () => {
    const f = fake();
    await expect(scoped(f, admission('denied'), async () => assertNativeSearchAdmitted(true))).rejects.toSatisfy(busy);
    await expect(scoped(f, admission('denied'), async () => assertNativeSearchAdmitted(false))).rejects.toSatisfy(busy);
    expect(f.calls).toEqual([]);
  });

  it('refuses a search in an exempt scope but allows the non-search read (F1)', async () => {
    const f = fake();
    await expect(scoped(f, admission('exempt'), async () => assertNativeSearchAdmitted(true))).rejects.toSatisfy(busy);
    await expect(scoped(f, admission('exempt'), async () => assertNativeSearchAdmitted(false))).resolves.toBeUndefined();
    expect(f.calls).toEqual([]);
  });

  it('refuses further statements once a request has read its ceiling', async () => {
    const f = fake();
    await scoped(f, admission('admitted', 20), async (b) => {
      assertNativeSearchAdmitted(true);
      await b.batch([b.prepare('rows:19')]);
      assertNativeSearchAdmitted(true);
      await b.batch([b.prepare('rows:1 more')]);
      expect(() => assertNativeSearchAdmitted(true)).toThrow();
      try { assertNativeSearchAdmitted(true); } catch (error) { expect(busy(error)).toBe(true); }
    });
  });

  it('does not gate the test and parity roots that carry no admission, or code outside any scope', async () => {
    const f = fake();
    await expect(scoped(f, undefined, async () => assertNativeSearchAdmitted(true))).resolves.toBeUndefined();
    expect(() => assertNativeSearchAdmitted(true)).not.toThrow();
  });
});
