import net from 'node:net';
import postgres from 'postgres';

export const DATABASE_PROBE_TIMEOUT_MS = 5_000;

/** Supported by the pinned driver's connection.js but absent from its typings. */
type OwnedSocket = { socket(options: { host: string[]; port: number[] }): Promise<net.Socket> };

type Connect = (url: string, timeoutMs: number) => {
  query(): Promise<unknown>;
  end(): Promise<void>;
};

const connect: Connect = (url, timeoutMs) => {
  // Independent of the shared pool, so a wedged pooled socket cannot make a
  // healthy database look unreachable. One connection, no pg_type
  // introspection (nothing here parses arrays), closed right after.
  //
  // The probe owns its TCP socket: postgres.js end()/terminate() only
  // half-closes (socket.end), which a stalled peer can hold open indefinitely.
  // Destroying the raw socket also tears down any TLS layer wrapped around it.
  const sockets = new Set<net.Socket>();
  let ended = false;
  let dialed = false;
  const options: postgres.Options<{}> & OwnedSocket = {
    max: 1,
    prepare: false,
    fetch_types: false,
    connect_timeout: Math.ceil(timeoutMs / 1_000),
    onnotice: () => {},
    socket: ({ host, port }) => new Promise<net.Socket>((resolve, reject) => {
      // Single use: the driver reconnects whenever a socket closes during
      // startup or with a query pending (including our own teardown). A probe
      // gets exactly one connection; any further dial fails it as unreachable.
      if (ended || dialed) return reject(new Error('database probe allows one connection'));
      dialed = true;
      const socket = net.connect(port[0]!, host[0]!);
      sockets.add(socket);
      // postgres.js reads this for the TLS server name, as on its own sockets.
      (socket as net.Socket & { host?: string }).host = host[0];
      socket.once('connect', () => resolve(socket));
      socket.once('error', reject);
    }),
  };
  const client = postgres(url, options);
  return {
    query: () => client`SELECT 1`,
    end: () => {
      ended = true;
      for (const socket of sockets) socket.destroy();
      return client.end({ timeout: 0 });
    },
  };
};

/**
 * Whether the database answers `SELECT 1` on a brand-new connection within
 * `timeoutMs`. Used only by the poll watchdog while the loop is already
 * unhealthy, at most once per probe interval. Without a URL it cannot judge,
 * so it reports reachable and the watchdog restarts as before.
 */
export async function databaseReachable(
  timeoutMs = DATABASE_PROBE_TIMEOUT_MS,
  open: Connect = connect,
): Promise<boolean> {
  const url = process.env.DATABASE_URL;
  if (!url) return true;
  let client: ReturnType<Connect>;
  try {
    client = open(url, timeoutMs);
  } catch {
    return true; // A local configuration fault is not a database verdict.
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
    });
    return await Promise.race([client.query().then(() => true, () => false), deadline]);
  } finally {
    clearTimeout(timer);
    void client.end().catch(() => {});
  }
}
