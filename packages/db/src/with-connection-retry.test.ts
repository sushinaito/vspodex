import { describe, expect, it, vi } from 'vitest';

import { withQueryAbort } from './query-abort';
import { QueryDeadlineError } from './query-deadline';
import { attachHandshakeRetry, attachQueryAbort, withHandshakeRetry } from './with-connection-retry';

function connectTimeout(): Error {
  return Object.assign(new Error('write CONNECT_TIMEOUT pooler.example.test:6543'), {
    code: 'CONNECT_TIMEOUT',
    errno: 'CONNECT_TIMEOUT',
  });
}

function connReset(): Error {
  return Object.assign(new Error('write ECONNRESET pooler.example.test:6543'), {
    code: 'ECONNRESET',
    errno: 'ECONNRESET',
  });
}

describe('attachHandshakeRetry', () => {
  it('rejects native await when the retry throws before returning a query', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const expired = new QueryDeadlineError(10_000);
    const firstAttempt = Promise.reject(connectTimeout());
    const firstQuery = { then: firstAttempt.then.bind(firstAttempt) };
    const query = attachHandshakeRetry<typeof firstQuery>(firstQuery, () => { throw expired; });
    // Native await/Promise.resolve ignores the promise returned by a thenable's
    // then method. A retry throw must reach its supplied rejection callback.
    const result = Promise.resolve(query).then(() => 'unexpected success', (err: unknown) => err);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      expect(await Promise.race([result, new Promise((resolve) => {
        timer = setTimeout(() => resolve('still pending'), 100);
      })])).toBe(expired);
    } finally {
      clearTimeout(timer);
    }
  });
  it('returns the first result when the query succeeds', async () => {
    const retry = vi.fn(() => Promise.resolve('retry'));
    await expect(attachHandshakeRetry(Promise.resolve('ok'), retry)).resolves.toBe('ok');
    expect(retry).not.toHaveBeenCalled();
  });

  it('retries once on CONNECT_TIMEOUT and returns the second result', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const retry = vi.fn(() => Promise.resolve('recovered'));
    await expect(attachHandshakeRetry(Promise.reject(connectTimeout()), retry)).resolves.toBe(
      'recovered',
    );
    expect(retry).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      '[db] handshake error — retrying once',
      'write CONNECT_TIMEOUT pooler.example.test:6543',
    );
    warn.mockRestore();
  });

  it('retries handshake failures even when the SQL is DML', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const unsafe = vi
      .fn()
      .mockRejectedValueOnce(connectTimeout())
      .mockResolvedValueOnce([{ id: 1 }]);
    const sql = { unsafe } as unknown as Parameters<typeof withHandshakeRetry>[0];
    const wrapped = withHandshakeRetry(sql);

    await expect(
      wrapped.unsafe('insert into notification_outbox (stream_id) values ($1)', ['abc']),
    ).resolves.toEqual([{ id: 1 }]);
    expect(unsafe).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it('does not retry ECONNRESET (ambiguous post-connect failure)', async () => {
    const retry = vi.fn(() => Promise.resolve('retry'));
    const err = connReset();
    await expect(attachHandshakeRetry(Promise.reject(err), retry)).rejects.toBe(err);
    expect(retry).not.toHaveBeenCalled();
  });

  it('does not retry a DML-shaped ECONNRESET', async () => {
    const unsafe = vi.fn().mockRejectedValue(connReset());
    const sql = { unsafe } as unknown as Parameters<typeof withHandshakeRetry>[0];
    const wrapped = withHandshakeRetry(sql);

    await expect(wrapped.unsafe('update stream set viewer_count = viewer_count + 1')).rejects.toMatchObject(
      { code: 'ECONNRESET' },
    );
    expect(unsafe).toHaveBeenCalledTimes(1);
  });

  it('does not retry a query-level error', async () => {
    const retry = vi.fn(() => Promise.resolve('retry'));
    const err = new Error('canceling statement due to statement timeout');
    await expect(attachHandshakeRetry(Promise.reject(err), retry)).rejects.toBe(err);
    expect(retry).not.toHaveBeenCalled();
  });

  it('surfaces the retry rejection when the second handshake also fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const again = connectTimeout();
    const retry = vi.fn(() => Promise.reject(again));
    await expect(attachHandshakeRetry(Promise.reject(connectTimeout()), retry)).rejects.toBe(
      again,
    );
    expect(retry).toHaveBeenCalledTimes(1);
  });

});

describe('withHandshakeRetry', () => {
  it('checks deadline ownership before constructing a query', async () => {
    const unsafe = vi.fn(() => Promise.resolve([]));
    const wrapped = withHandshakeRetry({ unsafe } as unknown as Parameters<typeof withHandshakeRetry>[0]);
    const expired = new QueryDeadlineError(10_000);
    await expect(withQueryAbort(new AbortController().signal,
      async () => wrapped.unsafe('select 1'), () => { throw expired; },
    )).rejects.toBe(expired);
    expect(unsafe).not.toHaveBeenCalled();
  });
  it('retries sql.unsafe once on a handshake failure', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const unsafe = vi
      .fn()
      .mockRejectedValueOnce(connectTimeout())
      .mockResolvedValueOnce([{ id: 1 }]);
    const sql = { unsafe } as unknown as Parameters<typeof withHandshakeRetry>[0];
    const wrapped = withHandshakeRetry(sql);

    await expect(wrapped.unsafe('select 1')).resolves.toEqual([{ id: 1 }]);
    expect(unsafe).toHaveBeenCalledTimes(2);
  });

  it('keeps object-row mode on the retry when .values() was not requested', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const modes: Array<'objects' | 'values'> = [];
    const unsafe = vi.fn(() => {
      const attempt = modes.length;
      modes.push('objects');
      const query = {
        values: vi.fn(() => {
          modes[attempt] = 'values';
          return query;
        }),
        then(
          onFulfilled?: ((value: unknown) => unknown) | null,
          onRejected?: ((reason: unknown) => unknown) | null,
        ) {
          const result =
            attempt === 0
              ? Promise.reject(connectTimeout())
              : Promise.resolve(
                  modes[attempt] === 'values' ? [['retry']] : [{ value: 'retry' }],
                );
          return result.then(onFulfilled, onRejected);
        },
      };
      return query;
    });
    const sql = { unsafe } as unknown as Parameters<typeof withHandshakeRetry>[0];

    await expect(withHandshakeRetry(sql).unsafe('select 1')).resolves.toEqual([
      { value: 'retry' },
    ]);
    expect(modes).toEqual(['objects', 'objects']);
  });

  it('reapplies .values() to the retry before Drizzle consumes positional rows', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const modes: Array<'objects' | 'values'> = [];
    const valuesCalls: Array<ReturnType<typeof vi.fn>> = [];
    const unsafe = vi.fn(() => {
      const attempt = modes.length;
      modes.push('objects');
      const query = {
        values: vi.fn(() => {
          modes[attempt] = 'values';
          return query;
        }),
        then(
          onFulfilled?: ((value: unknown) => unknown) | null,
          onRejected?: ((reason: unknown) => unknown) | null,
        ) {
          const result =
            attempt === 0
              ? Promise.reject(connectTimeout())
              : Promise.resolve(
                  modes[attempt] === 'values' ? [['retry']] : [{ value: 'retry' }],
                );
          return result.then(onFulfilled, onRejected);
        },
      };
      valuesCalls.push(query.values);
      return query;
    });
    const sql = { unsafe } as unknown as Parameters<typeof withHandshakeRetry>[0];

    await expect(withHandshakeRetry(sql).unsafe('select 1').values()).resolves.toEqual([
      ['retry'],
    ]);
    expect(modes).toEqual(['values', 'values']);
    expect(valuesCalls).toHaveLength(2);
    expect(valuesCalls[1]).toHaveBeenCalledOnce();
  });
});

describe('attachQueryAbort', () => {
  function fakeQuery(result: Promise<unknown>) {
    const query = {
      cancel: vi.fn(),
      values: vi.fn(() => query),
      then(
        onFulfilled?: ((value: unknown) => unknown) | null,
        onRejected?: ((reason: unknown) => unknown) | null,
      ) {
        return result.then(onFulfilled, onRejected);
      },
    };
    return query;
  }

  it('cancels a pending query when the signal aborts', () => {
    const controller = new AbortController();
    const query = fakeQuery(new Promise(() => {}));
    expect(attachQueryAbort(query, controller.signal)).toBe(query);
    expect(query.cancel).not.toHaveBeenCalled();
    controller.abort();
    expect(query.cancel).toHaveBeenCalledOnce();
  });

  it('cancels immediately when the signal is already aborted', () => {
    const controller = new AbortController();
    controller.abort();
    const query = fakeQuery(new Promise(() => {}));
    attachQueryAbort(query, controller.signal);
    expect(query.cancel).toHaveBeenCalledOnce();
  });

  it('drops the listener once the query settles', async () => {
    const controller = new AbortController();
    const query = fakeQuery(Promise.resolve([{ id: 1 }]));
    attachQueryAbort(query, controller.signal);
    await expect(query).resolves.toEqual([{ id: 1 }]);
    controller.abort();
    expect(query.cancel).not.toHaveBeenCalled();
  });

  it('does not start execution: .then is only wrapped, never called', () => {
    const controller = new AbortController();
    const then = vi.fn();
    const query = { cancel: vi.fn(), then };
    attachQueryAbort(query, controller.signal);
    expect(then).not.toHaveBeenCalled();
  });

  it('leaves queries without a signal or without cancel() untouched', () => {
    const query = fakeQuery(new Promise(() => {}));
    expect(attachQueryAbort(query, undefined)).toBe(query);
    const plain = { then: vi.fn() };
    expect(attachQueryAbort(plain, new AbortController().signal)).toBe(plain);
  });

  it('through withHandshakeRetry, the retry query is cancellable too', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const controller = new AbortController();
    const queries: ReturnType<typeof fakeQuery>[] = [];
    const unsafe = vi.fn(() => {
      const attempt = queries.length;
      const query = fakeQuery(attempt === 0 ? Promise.reject(connectTimeout()) : new Promise(() => {}));
      queries.push(query);
      return query;
    });
    const sql = { unsafe } as unknown as Parameters<typeof withHandshakeRetry>[0];
    const wrapped = withHandshakeRetry(sql);

    const pending = withQueryAbort(controller.signal, async () => wrapped.unsafe('select 1'));
    await vi.waitFor(() => expect(queries).toHaveLength(2));
    controller.abort();
    expect(queries[0]!.cancel).not.toHaveBeenCalled();
    expect(queries[1]!.cancel).toHaveBeenCalledOnce();
    void pending.catch(() => {});
  });

  it('through withHandshakeRetry, a query outside any abort chain is untouched', async () => {
    const query = fakeQuery(Promise.resolve([{ id: 1 }]));
    const sql = { unsafe: vi.fn(() => query) } as unknown as Parameters<typeof withHandshakeRetry>[0];
    await expect(withHandshakeRetry(sql).unsafe('select 1')).resolves.toEqual([{ id: 1 }]);
    expect(query.cancel).not.toHaveBeenCalled();
  });
});

describe('cancellation observes the driver canceller', () => {
  it('retains active cancellation until its socket settles, including failure', async () => {
    let reject!: (error: Error) => void;
    const socket = new Promise<void>((_, failed) => { reject = failed; });
    const keepAlive = vi.fn();
    const controller = new AbortController();
    const query = { canceller: vi.fn(() => socket), then: vi.fn() };
    attachQueryAbort(query, controller.signal, keepAlive);
    expect(keepAlive).not.toHaveBeenCalled();
    controller.abort();
    expect(keepAlive).toHaveBeenCalledOnce();
    let finished = false;
    const cleanup = keepAlive.mock.calls[0]![0] as Promise<void>;
    void cleanup.then(() => { finished = true; });
    await Promise.resolve();
    expect(finished).toBe(false);
    reject(new Error('cancel socket refused'));
    await expect(cleanup).resolves.toBeUndefined();
    expect(finished).toBe(true);
  });

  it('registers no background task when queued cancellation is synchronous', () => {
    const keepAlive = vi.fn();
    const controller = new AbortController();
    attachQueryAbort({ canceller: vi.fn(), then: vi.fn() }, controller.signal, keepAlive);
    controller.abort();
    expect(keepAlive).not.toHaveBeenCalled();
  });

  it('passes the request owner through the driver wrapper without starting lazy SQL', async () => {
    const keepAlive = vi.fn();
    const controller = new AbortController();
    const then = vi.fn();
    const query = { canceller: () => Promise.resolve(), then };
    const wrapped = withHandshakeRetry({ unsafe: () => query } as unknown as Parameters<typeof withHandshakeRetry>[0], keepAlive);
    await withQueryAbort(controller.signal, async () => {
      wrapped.unsafe('select 1');
      expect(then).not.toHaveBeenCalled();
      controller.abort();
    });
    expect(keepAlive).toHaveBeenCalledOnce();
    await expect(keepAlive.mock.calls[0]![0]).resolves.toBeUndefined();
  });

  it('calls the canceller once, clears it, and swallows its rejected promise', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);
    try {
      const controller = new AbortController();
      const canceller = vi.fn(() => Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })));
      const query = { canceller, cancel: vi.fn(), then: (f?: ((v: unknown) => unknown) | null) => Promise.resolve(f?.(undefined)) };
      attachQueryAbort(query, controller.signal);
      controller.abort();
      expect(canceller).toHaveBeenCalledOnce();
      expect(canceller).toHaveBeenCalledWith(query);
      expect(query.canceller).toBeNull();
      expect(query.cancel).not.toHaveBeenCalled();
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('falls back to cancel() for doubles without a canceller and survives a throwing cancel', () => {
    const controller = new AbortController();
    const cancel = vi.fn(() => { throw new Error('already settled'); });
    const query = { cancel, then: vi.fn() };
    attachQueryAbort(query, controller.signal);
    expect(() => controller.abort()).not.toThrow();
    expect(cancel).toHaveBeenCalledOnce();
  });
});
