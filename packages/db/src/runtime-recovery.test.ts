import { once } from 'node:events';
import { createRequire } from 'node:module';
import { createServer, type Socket } from 'node:net';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type postgres from 'postgres';
import { expect, it, vi } from 'vitest';
import { withHandshakeRetry } from './with-connection-retry';
import { withQueryAbort } from './query-abort';
import { QueryDeadlineError } from './query-deadline';

const require = createRequire(import.meta.url);
const authMessage = '(EAUTHTIMEOUT) timeout while waiting for message';
const i16 = (n: number) => { const b = Buffer.alloc(2); b.writeInt16BE(n); return b; };
const i32 = (n: number) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
const str = (s: string) => Buffer.from(s + '\0');
const msg = (t: string, b: Buffer) => Buffer.concat([Buffer.from(t), i32(b.length + 4), b]);
const ready = () => msg('Z', Buffer.from('I'));
const error = (code: string) => msg('E', Buffer.concat([
  str('SFATAL'), str('VFATAL'), str('C' + code), str('M' + authMessage), Buffer.from([0]),
]));
const row = () => Buffer.concat([
  msg('T', Buffer.concat([i16(1), str('n'), i32(0), i16(0), i32(23), i16(4), i32(-1), i16(0)])),
  msg('D', Buffer.concat([i16(1), i32(1), Buffer.from('1')])), msg('C', str('SELECT 1')), ready(),
]);

// Use each actual conditional-export entry, against loopback wire frames.
for (const entry of ['cjs', 'esm'] as const) {
  it.each([
    { name: 'retries only a proven pre-dispatch auth timeout', fails: 1, code: '08006', postDispatch: false, connections: 2, statements: 1, succeeds: true },
    { name: 'stops after the second authentication failure', fails: 2, code: '08006', postDispatch: false, connections: 2, statements: 0, succeeds: false },
    { name: 'does not replay the identical message after SQL dispatch', fails: 0, code: '08006', postDispatch: true, connections: 1, statements: 1, succeeds: false },
    { name: 'does not retry an unrelated authentication failure', fails: 1, code: '28P01', postDispatch: false, connections: 1, statements: 0, succeeds: false },
    { name: 'settles native await when ownership expires before the retry', fails: 1, code: '08006', postDispatch: false, connections: 1, statements: 0, succeeds: false, expireBeforeRetry: true },
  ])(`${entry}: $name`, async (scenario) => {
    const factory: typeof postgres = entry === 'cjs' ? require('postgres')
      : (await import(pathToFileURL(resolve(dirname(require.resolve('postgres')), '../../src/index.js')).href)).default;
    const sockets = new Set<Socket>();
    let connections = 0;
    let expired = false;
    const deadline = new QueryDeadlineError(10_000);
    const statements: string[] = [];
    const server = createServer((socket) => {
      const connection = ++connections;
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
      let startup = true;
      let buf = Buffer.alloc(0);
      socket.on('data', (bytes) => {
        buf = Buffer.concat([buf, bytes]);
        if (startup) {
          if (buf.length < 8 || buf.length < buf.readInt32BE(0)) return;
          buf = buf.subarray(buf.readInt32BE(0));
          startup = false;
          if (connection <= scenario.fails) {
            expired = 'expireBeforeRetry' in scenario;
            socket.end(error(scenario.code));
            return;
          }
          socket.write(Buffer.concat([msg('R', i32(0)), msg('K', Buffer.concat([i32(42), i32(7)])), ready()]));
        }
        while (buf.length >= 5 && buf.length >= buf.readInt32BE(1) + 1) {
          const type = String.fromCharCode(buf[0]!);
          const length = buf.readInt32BE(1) + 1;
          const payload = buf.subarray(5, length - 1).toString();
          buf = buf.subarray(length);
          if (type === 'Q') {
            statements.push(payload);
            if (scenario.postDispatch) socket.end(error(scenario.code));
            else socket.write(row());
          } else if (type === 'X') socket.end();
        }
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const client = withHandshakeRetry(factory(`postgres://fixture:fixture@127.0.0.1:${(server.address() as { port: number }).port}/fixture`, {
      ssl: false, max: 1, max_pipeline: 0, prepare: false, fetch_types: false, connect_timeout: 1,
    }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const pending = withQueryAbort(new AbortController().signal,
        async () => await client.unsafe('select 1 as n').values(),
        () => { if (expired) throw deadline; },
      );
      const outcome = await pending.then(
        (rows) => ({ rows, error: null }), (error: Record<string, unknown>) => ({ rows: null, error }),
      );
      if (scenario.succeeds) expect(outcome.rows).toEqual([[1]]);
      else if ('expireBeforeRetry' in scenario) expect(outcome.error).toBe(deadline);
      else {
        expect(outcome.error?.code).toBe(scenario.code);
        expect(outcome.error?.postgres_js_pre_dispatch).toBe(scenario.postDispatch || scenario.code !== '08006' ? undefined : true);
      }
      expect(connections).toBe(scenario.connections);
      expect(statements).toHaveLength(scenario.statements);
      expect(warn).toHaveBeenCalledTimes('expireBeforeRetry' in scenario ? 1 : scenario.connections - 1);
    } finally {
      warn.mockRestore();
      await client.end({ timeout: 0 });
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((done) => server.close(() => done()));
    }
  }, 5000);
}
