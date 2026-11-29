import net from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { databaseReachable } from './database-reachable';

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

function client(query: () => Promise<unknown>) {
  const end = vi.fn(async () => {});
  return { open: vi.fn(() => ({ query, end })), end };
}

describe('databaseReachable', () => {
  it('is true when a fresh connection answers and always closes it', async () => {
    vi.stubEnv('DATABASE_URL', 'postgres://probe');
    const { open, end } = client(async () => [{ '?column?': 1 }]);
    await expect(databaseReachable(5_000, open)).resolves.toBe(true);
    expect(open).toHaveBeenCalledWith('postgres://probe', 5_000);
    expect(end).toHaveBeenCalledOnce();
  });

  it('is false when the query fails', async () => {
    vi.stubEnv('DATABASE_URL', 'postgres://probe');
    const { open, end } = client(async () => { throw new Error('EAUTHTIMEOUT'); });
    await expect(databaseReachable(5_000, open)).resolves.toBe(false);
    expect(end).toHaveBeenCalledOnce();
  });

  it('is false when nothing answers before the deadline', async () => {
    vi.useFakeTimers();
    vi.stubEnv('DATABASE_URL', 'postgres://probe');
    const { open, end } = client(() => new Promise(() => {}));
    const result = databaseReachable(5_000, open);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(result).resolves.toBe(false);
    expect(end).toHaveBeenCalledOnce();
  });

  it('cannot judge without a URL or a client, so reports reachable', async () => {
    vi.stubEnv('DATABASE_URL', '');
    const { open } = client(async () => []);
    await expect(databaseReachable(5_000, open)).resolves.toBe(true);
    expect(open).not.toHaveBeenCalled();
    vi.stubEnv('DATABASE_URL', 'postgres://probe');
    await expect(databaseReachable(5_000, () => { throw new Error('bad url'); })).resolves.toBe(true);
  });

  describe('with the real driver against a peer that stalls after startup', () => {
    // Completes PostgreSQL startup, then never answers a query and never closes
    // its side (allowHalfOpen). After the client's FIN it keeps writing: a
    // destroyed client socket answers with a reset, while a half-closed one
    // (postgres.js end/terminate alone) stays readable and keeps accepting.
    let server: net.Server;
    const open = new Set<net.Socket>();
    beforeAll(async () => {
      server = net.createServer({ allowHalfOpen: true }, (socket) => {
        open.add(socket);
        socket.on('close', () => open.delete(socket));
        socket.on('error', () => socket.destroy());
        socket.on('end', () => {
          const poke = setInterval(() => socket.writable ? socket.write('x') : clearInterval(poke), 20);
          socket.on('close', () => clearInterval(poke));
        });
        socket.once('data', () => socket.write(Buffer.from([
          0x52, 0, 0, 0, 8, 0, 0, 0, 0,             // AuthenticationOk
          0x4b, 0, 0, 0, 12, 0, 0, 0, 1, 0, 0, 0, 2, // BackendKeyData
          0x5a, 0, 0, 0, 5, 0x49,                   // ReadyForQuery (idle)
        ])));
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    });
    afterAll(async () => {
      for (const socket of open) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    });

    it('reports unreachable and destroys every probe socket', async () => {
      const { port } = server.address() as net.AddressInfo;
      vi.stubEnv('DATABASE_URL', `postgresql://probe@127.0.0.1:${port}/probe`);
      for (let i = 0; i < 3; i++) {
        await expect(databaseReachable(300)).resolves.toBe(false);
        await vi.waitFor(() => expect(open.size).toBe(0), { timeout: 1_000 });
      }
    });
  });

  it('opens one connection per probe even when the peer closes during startup', async () => {
    // The driver reconnects when a socket closes before ReadyForQuery; each of
    // those would otherwise be another physical connection within one probe.
    let accepted = 0;
    const server = net.createServer((socket) => {
      accepted++;
      socket.on('error', () => {});
      socket.once('data', () => socket.end()); // Close after the startup packet.
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as net.AddressInfo;
      vi.stubEnv('DATABASE_URL', `postgresql://probe@127.0.0.1:${port}/probe`);
      await expect(databaseReachable(1_000)).resolves.toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 300)); // Room for late redials.
      expect(accepted).toBe(1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
