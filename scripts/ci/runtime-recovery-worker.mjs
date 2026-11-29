/** One isolated driver entry point. Loopback only; never reads DATABASE_URL. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { writeFileSync } from 'node:fs';

const i16 = n => { const b = Buffer.alloc(2); b.writeInt16BE(n); return b; };
const i32 = n => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
const str = s => Buffer.from(s + '\0');
const msg = (t, b) => Buffer.concat([Buffer.from(t), i32(b.length + 4), b]);
const ready = () => msg('Z', Buffer.from('I'));
const row = () => Buffer.concat([
  msg('T', Buffer.concat([i16(1), str('n'), i32(0), i16(0), i32(23), i16(4), i32(-1), i16(0)])),
  msg('D', Buffer.concat([i16(1), i32(1), Buffer.from('1')])), msg('C', str('SELECT 1')), ready(),
]);

// The outer child-process deadline also covers module loading, synchronous
// hangs and leaked handles. These deadlines preserve a more useful phase.
export async function within(operation, ms, phase) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${phase} timed out after ${ms}ms`)), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function runRecoveryCase(postgres, resultPath, metadata, {
  phaseMs = 1500,
  cleanupMs = 1000,
} = {}) {
  const check = { name: 'cancel-initial-then-recover', ...metadata, passed: false, phase: 'listen' };
  const save = () => writeFileSync(resultPath, JSON.stringify(check, null, 2) + '\n');
  const step = (phase, operation, ms = phaseMs) => {
    check.phase = phase;
    save();
    return within(operation, ms, phase);
  };
  const live = new Set();
  let allowStartup;
  const startup = new Promise(resolve => { allowStartup = resolve; });
  let sawStartup;
  const started = new Promise(resolve => { sawStartup = resolve; });
  const applicationStatements = [];
  const server = createServer(socket => {
    live.add(socket);
    socket.on('close', () => live.delete(socket));
    socket.on('error', () => {});
    let initialized = false;
    let buf = Buffer.alloc(0);
    socket.on('data', bytes => {
      buf = Buffer.concat([buf, bytes]);
      if (!initialized) {
        if (buf.length < 8 || buf.length < buf.readInt32BE(0)) return;
        buf = buf.subarray(buf.readInt32BE(0));
        initialized = true;
        sawStartup();
        void startup.then(() => {
          if (!socket.destroyed) socket.write(Buffer.concat([msg('R', i32(0)), msg('K', Buffer.concat([i32(4242), i32(7)])), ready()]));
        });
      }
      while (buf.length >= 5 && buf.length >= buf.readInt32BE(1) + 1) {
        const t = String.fromCharCode(buf[0]);
        const length = buf.readInt32BE(1) + 1;
        const payload = buf.subarray(5, length - 1).toString();
        buf = buf.subarray(length);
        if (t === 'Q') { applicationStatements.push(payload); socket.write(row()); }
        else if (t === 'S') socket.write(ready());
        else if (t === 'X') socket.end();
      }
    });
  });
  let sql;
  try {
    await step('listen', () => {
      const listening = once(server, 'listening');
      server.listen(0, '127.0.0.1');
      return listening;
    });
    sql = postgres(`postgres://fixture:fixture@127.0.0.1:${server.address().port}/fixture`, {
      ssl: false, max: 1, max_pipeline: 0, prepare: false, fetch_types: false, connect_timeout: 1,
    });
    const first = sql.unsafe('select 1 as cancelled_initial').simple();
    const firstOutcome = Promise.resolve(first).then(() => 'executed', error => error.code);
    await step('startup', () => started);
    await step('cancellation', () => first.canceller(first));
    assert.equal(await step('cancelled-query-settlement', () => firstOutcome), '57014');
    const result = await step('subsequent-query', () => {
      const next = Promise.resolve(sql.unsafe('select 1 as n').simple());
      allowStartup();
      return next;
    });
    assert.equal(result[0].n, 1);
    assert.deepEqual(applicationStatements, ['select 1 as n'], 'abandoned query must never execute');
  } catch (error) {
    check.error = error.message;
    check.failurePhase = check.phase;
    // Persist the primary failure BEFORE any awaited teardown.
    save();
  } finally {
    allowStartup();
    try {
      if (sql) await step('driver-cleanup', () => sql.end({ timeout: 0 }), cleanupMs);
    } catch (error) {
      check.cleanupErrors = [error.message];
      save();
    } finally {
      // Shutdown failure must never prevent fixture socket destruction.
      const closedSockets = Promise.all([...live].map(socket => new Promise(resolve => {
        socket.once('close', resolve);
        socket.destroy();
      })));
      try {
        await step('fixture-cleanup', () => Promise.all([closedSockets, new Promise((resolve, reject) => {
          server.close(error => error && error.code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolve());
        })]), cleanupMs);
      } catch (error) {
        (check.cleanupErrors ??= []).push(error.message);
      }
      check.openFixtureSockets = live.size;
      check.passed = !check.error && !check.cleanupErrors?.length && live.size === 0;
      check.phase = 'complete';
      save();
    }
  }
  return check;
}
