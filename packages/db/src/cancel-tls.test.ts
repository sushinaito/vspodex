import { afterAll, beforeAll, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createSecureContext, TLSSocket, type SecureContext } from 'node:tls';
import { pathToFileURL } from 'node:url';
import type postgres from 'postgres';

const require = createRequire(import.meta.url);
let directory: string;
let context: SecureContext;
beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), 'postgres-cancel-tls-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', join(directory, 'key.pem'), '-out', join(directory, 'cert.pem'),
    '-subj', '/CN=localhost', '-days', '1'], { stdio: 'ignore' });
  context = createSecureContext({ key: readFileSync(join(directory, 'key.pem')), cert: readFileSync(join(directory, 'cert.pem')) });
});
afterAll(() => { if (directory) rmSync(directory, { recursive: true, force: true }); });

const i32 = (value: number) => { const b = Buffer.alloc(4); b.writeInt32BE(value); return b; };
const message = (kind: string, body: Buffer) => Buffer.concat([Buffer.from(kind), i32(body.length + 4), body]);
const ready = () => message('Z', Buffer.from('I'));
for (const entry of ['cjs', 'esm'] as const) for (const mode of ['simple', 'describe', 'disconnect'] as const) {
  it(`${entry}/${mode}: cancellation owns the original protocol recovery`, async () => {
    const factory: typeof postgres = entry === 'cjs' ? require('postgres')
      : (await import(pathToFileURL(resolve(dirname(require.resolve('postgres')), '../../src/index.js')).href)).default;
    const sockets = new Set<Socket>();
    let main: TLSSocket | undefined;
    let started!: () => void;
    const dispatched = new Promise<void>((resolve) => { started = resolve; });
    let cancellations = 0;
    let recovered = false;
    let cancelled = false;
    const server = createServer((raw) => {
      sockets.add(raw);
      raw.on('error', () => {});
      raw.once('data', () => {
        raw.write('S');
        const socket = new TLSSocket(raw, { isServer: true, secureContext: context });
        sockets.add(socket);
        socket.on('error', () => {});
        let startup = true;
        let buffer = Buffer.alloc(0);
        socket.on('data', (bytes) => {
          buffer = Buffer.concat([buffer, bytes]);
          if (startup) {
            if (buffer.length < 8 || buffer.length < buffer.readInt32BE(0)) return;
            const length = buffer.readInt32BE(0);
            if (buffer.readInt32BE(4) === 80877102) {
              cancellations++;
              cancelled = true;
              socket.end();
              setTimeout(() => {
                if (mode === 'disconnect') { main!.destroy(); return; }
                main!.write(message('E', Buffer.from('SERROR\0VERROR\0C57014\0Mcanceling statement due to user request\0\0')));
                if (mode === 'simple') { recovered = true; main!.write(ready()); }
              }, 40);
              return;
            }
            startup = false;
            buffer = buffer.subarray(length);
            main = socket;
            socket.write(Buffer.concat([message('R', i32(0)), message('K', Buffer.concat([i32(42), i32(7)])), ready()]));
          }
          while (buffer.length >= 5 && buffer.length >= buffer.readInt32BE(1) + 1) {
            const kind = buffer[0];
            buffer = buffer.subarray(buffer.readInt32BE(1) + 1);
            if (kind === 81 || kind === 68) started();
            if (kind === 83 && cancelled) {
              setTimeout(() => { recovered = true; socket.write(ready()); }, 40);
            }
            if (kind === 88) socket.end();
          }
        });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const client = factory(`postgres://fixture:fixture@127.0.0.1:${(server.address() as { port: number }).port}/fixture`, {
      // The test generates its own localhost-only certificate above.
      ssl: { rejectUnauthorized: false }, max: 1, prepare: false, fetch_types: false, connect_timeout: 1,
    });
    const query = mode === 'describe' ? client.unsafe('select $1', [1]) : client.unsafe('select 1');
    const result = Promise.resolve(query).catch((error: { code: string }) => error);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await dispatched;
      const cancellation = (query as unknown as { canceller: (query: unknown) => Promise<void> }).canceller(query);
      const completion = await Promise.race([cancellation.then(() => 'settled', () => 'disconnected'), new Promise((resolve) => {
        timer = setTimeout(() => resolve('orphaned'), 500);
      })]);
      expect(completion).toBe(mode === 'disconnect' ? 'disconnected' : 'settled');
      if (mode !== 'disconnect') expect(recovered).toBe(true);
      expect(await result).toMatchObject({ code: mode === 'disconnect' ? 'CONNECTION_CLOSED' : '57014' });
      expect(cancellations).toBe(1);
    } finally {
      clearTimeout(timer);
      await client.end({ timeout: 0 });
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 5000);
}
