import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildSchema } from './schema.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const catalog = JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json', import.meta.url)));
const wr = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const tools = createRequire(wr.resolve('wrangler/package.json'));
const { build } = tools('esbuild');
const url = 'https://staging.vspodex.app/api/internal/d1';
const namespace = 'vspodex-staging-app-v1';
const secret = 'a'.repeat(64);
const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const bytes = new TextEncoder();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function signed(payload, options = {}) {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const target = options.url ?? url, scope = options.namespace ?? namespace;
  const nonce = options.id ?? crypto.randomUUID(), at = String(options.at ?? Date.now());
  const key = await crypto.subtle.importKey('raw', bytes.encode(options.secret ?? secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, bytes.encode(['D1', '1', target, scope, nonce, at, body].join('\n')));
  return new Request(target, { method: 'POST', headers: { 'content-type': 'application/json', 'x-d1-namespace': scope, 'x-d1-request-id': nonce, 'x-d1-issued-at': at, 'x-d1-signature': Buffer.from(mac).toString('hex') }, body });
}

test('Node D1 client through authenticated real workerd data endpoint', async t => {
  const dir = mkdtempSync(tmpdir() + '/d1-remote-runtime-');
  let mf;
  try {
    const native = await build({ stdin: { resolveDir: root, contents: `
      import worker from './apps/web/cloudflare/worker.mjs';
      let calls=0;const originals=new WeakMap();
      const statement=(s,fault)=>{const w={bind:(...v)=>statement(s.bind(...v),fault),all:()=>{calls++;if(fault)throw new Error('Network connection lost');return s.all()},run:()=>{calls++;return s.run()},raw:(...a)=>{calls++;return s.raw(...a)},first:(...a)=>{calls++;return s.first(...a)}};originals.set(w,s);return w;};
      export default{async fetch(request,env){const binding=env.APP_DB?{prepare:q=>statement(env.APP_DB.prepare(q),q.includes('fixture_binding_fault')),batch:q=>{calls++;return env.APP_DB.batch(q.map(s=>originals.get(s)))}}:undefined;const response=await worker.fetch(request,{...env,APP_DB:binding},{waitUntil:()=>{}});const headers=new Headers(response.headers);headers.set('x-fixture-d1-calls',String(calls));return new Response(response.body,{status:response.status,headers});}};
    ` }, bundle: true, write: false, format: 'esm', platform: 'neutral', external: ['node:async_hooks'], plugins: [{name:'offline-next',setup(b){b.onResolve({filter:/\.open-next\/worker\.js$/},()=>({path:'next',namespace:'fixture'}));b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:'export class DOQueueHandler{};export default{fetch(){return new Response("fixture Next response")}};'}));}}] });
    const client = await build({ stdin: { resolveDir: root, contents: `export * from './packages/db/src/d1/remote.ts';export {createD1Db,channel,eq,createYouTubeAdmission} from './packages/db/src/d1/index.ts';export {YouTubeClient,youtubeQuotaDay} from '@tsukimi/platform';export {isUnansweredDatabaseFailure} from './apps/worker/src/lib/poll-early-retry.ts';` }, bundle: true, write: false, format: 'esm', platform: 'node', nodePaths: [root + 'packages/db/node_modules'] });
    writeFileSync(dir + '/client.mjs', client.outputFiles[0].text);
    const runtime = await import(pathToFileURL(dir + '/client.mjs'));
    const { Miniflare, convertV4MiniflareOptions } = tools('miniflare');
    const options = { cf: false, workers: [{ name: 'd1-remote', modules: true, script: native.outputFiles[0].text, compatibilityDate: '2026-09-01', compatibilityFlags: ['nodejs_compat'], d1Databases: { APP_DB: 'd1-remote-local' }, bindings: { D1_WORKER_ENABLED: '1', D1_WORKER_SECRET: secret, D1_WORKER_ORIGIN: 'https://staging.vspodex.app', D1_WORKER_NAMESPACE: namespace } }] };
    mf = new Miniflare({ ...convertV4MiniflareOptions(options), telemetry: { enabled: false } });
    const dispatch = async request => mf.dispatchFetch(request.url, { method: request.method, headers: Object.fromEntries(request.headers), body: request.body ? await request.arrayBuffer() : undefined });
    const d1 = await mf.getD1Database('APP_DB');
    for (const s of buildSchema(catalog, { allowIncompleteForLocalTests: true }).statements) await d1.prepare(s.sql).run();
    await d1.prepare('CREATE TABLE transport_fixture(id INTEGER PRIMARY KEY,value TEXT NOT NULL,n INTEGER,b BLOB)').run();
    let requests = 0, last, dispatched = 0, receivedBytes = 0, sentBytes = 0;
    const transport = async (target, init) => {
      requests++; sentBytes += Buffer.byteLength(init.body);
      last = new Request(target, init);
      const response = await dispatch(last.clone());
      dispatched = Number(response.headers.get('x-fixture-d1-calls'));
      receivedBytes += Buffer.byteLength(await response.clone().text());
      return response;
    };
    const remote = overrides => runtime.createRemoteD1({ url, namespace, secret, fetch: transport, ...overrides });
    const db = remote();
    const raw = async (payload, overrides) => {
      const r = await dispatch(await signed(payload, overrides));
      const before = dispatched; dispatched = Number(r.headers.get('x-fixture-d1-calls'));
      return { r, delta: dispatched - before, body: await r.json() };
    };
    const query = { mode: 'all', statements: [{ sql: 'SELECT 1 AS n', params: [] }] };

    await t.test('original failure receipts preserve only bounded transport metadata without retry or authority', async () => {
      assert.equal(typeof runtime.remoteD1Failure, 'function');
      for (const [mode, stage, status, code] of [
        ['native', 'database', 500, 'review_claude_usage_denied'],
        ['settlement', 'database', 500, 'review_claude_settlement_denied'],
        ['near', 'database', 500, null],
        ['wrong-id', 'envelope', 500, null],
        ['unlisted', 'database', 500, null],
        ['private', 'database', 500, null],
        ['network', 'transport', null, null],
        ['http', 'http', 403, null],
        ['json', 'decode', 200, null],
      ]) {
        let sent = 0, originalId;
        if (['native','settlement','near','private'].includes(mode)) await d1.prepare(`CREATE TRIGGER fixture_diagnostic BEFORE INSERT ON transport_fixture WHEN NEW.id=950 BEGIN SELECT RAISE(ABORT,'${mode === 'native' ? 'review_claude_usage_denied' : mode === 'settlement' ? 'review_claude_settlement_denied' : mode === 'near' ? 'review_claude_usage_denied: private-secret-value' : 'private-secret-value'}');END`).run();
        try {
          const diagnosticClient = remote({fetch: async (u, opts) => {
            sent++; originalId = opts.headers['x-d1-request-id'];
            if (mode === 'wrong-id' || mode === 'unlisted') return Response.json({version:1,id:mode==='wrong-id'?id(999):originalId,namespace,ok:false,error:'database',diagnostic:mode==='unlisted'?'private-secret-value':'review_claude_usage_denied'},{status:500});
            if (mode === 'network') throw Error('private-secret-value');
            if (mode === 'http') return new Response('private-secret-value', {status:403});
            if (mode === 'json') return new Response('private-secret-value', {headers:{'content-type':'application/json'}});
            return transport(u, opts);
          }});
          let actualError;
          await assert.rejects(diagnosticClient.prepare("INSERT INTO transport_fixture(id,value)VALUES(950,'private-secret-value')").run(), e => { actualError=e; return /D1 remote/.test(e.message); });
          const receipt = runtime.remoteD1Failure(actualError);
          assert.deepEqual(receipt, {stage,httpStatus:status,requestId:originalId,code});
          assert.equal(Object.isFrozen(receipt),true); assert.equal(sent,1);
          assert.equal(runtime.remoteD1Failure({...receipt}),undefined);
          assert.equal(runtime.remoteD1Failure(Error('private-secret-value')),undefined);
          assert.doesNotMatch(JSON.stringify(receipt),/private|secret|INSERT/);
          assert.ok(Buffer.byteLength(JSON.stringify(receipt))<256);
          assert.equal(await d1.prepare('SELECT count(*) n FROM transport_fixture WHERE id=950').first('n'),0);
        } finally { if (['native','settlement','near','private'].includes(mode)) await d1.prepare('DROP TRIGGER fixture_diagnostic').run(); }
      }
    });

    await t.test('a binding fault that never reached D1 crosses as an unanswered 503, with one attempt', async () => {
      let sent = 0, originalId, failure;
      const faulted = remote({ fetch: async (u, opts) => { sent++; originalId = opts.headers['x-d1-request-id']; return transport(u, opts); } });
      await assert.rejects(faulted.prepare("SELECT 'fixture_binding_fault'").all(), e => { failure = e; return /D1 remote/.test(e.message); });
      assert.deepEqual(runtime.remoteD1Failure(failure), { stage: 'http', httpStatus: 503, requestId: originalId, code: null });
      assert.equal(runtime.isUnansweredDatabaseFailure(failure), true);
      assert.equal(sent, 1);
    });

    await t.test('prepared bind, immutable reuse, native metadata, blob/null and UTF-8 survive the connection', async () => {
      const prepared = db.prepare('INSERT INTO transport_fixture(id,value,n,b)VALUES(?,?,?,?) RETURNING id,value,n,b');
      const first = prepared.bind(1, '夢野\u0000あかり', null, new Uint8Array([0, 255, 3]));
      const second = prepared.bind(2, '二', 17, new Uint8Array([4, 5]).buffer);
      const result = await db.batch([first, second]);
      assert.deepEqual(result.map(r => r.results[0]), [{ id: 1, value: '夢野\u0000あかり', n: null, b: [0, 255, 3] }, { id: 2, value: '二', n: 17, b: [4, 5] }]);
      assert.ok(result.every(r => r.success && r.meta.rows_written > 0));
      assert.equal(await db.prepare('SELECT value FROM transport_fixture WHERE id=?').bind(2).first('value'), '二');
      assert.equal(await db.prepare('SELECT value FROM transport_fixture WHERE id=99').first(), null);
      assert.deepEqual((await db.prepare('SELECT id FROM transport_fixture ORDER BY id').all()).results, [{ id: 1 }, { id: 2 }]);
    });
    await t.test('raw preserves SQLite column order including integer-like aliases and optional column names', async () => {
      const statement = db.prepare('SELECT 7 AS "2",9 AS "1"');
      assert.deepEqual(await statement.raw(), [[7, 9]]);
      assert.deepEqual(await statement.raw({ columnNames: true }), [['2', '1'], [7, 9]]);
    });
    await t.test('typed native Drizzle values and atomic batch rollback work over the HTTP boundary', async () => {
      const typed = runtime.createD1Db(db);
      await typed.insert(runtime.channel).values({ id: id(1), slug: 'remote-fixture', displayName: '夢野あかり', primaryPlatform: 'youtube', aliases: ['あかり'], isActive: true });
      const rows = await typed.select({ name: runtime.channel.displayName, aliases: runtime.channel.aliases, active: runtime.channel.isActive, created: runtime.channel.createdAt }).from(runtime.channel).where(runtime.eq(runtime.channel.id, id(1)));
      assert.equal(rows[0].name, '夢野あかり'); assert.deepEqual(rows[0].aliases, ['あかり']); assert.equal(rows[0].active, true); assert.ok(rows[0].created instanceof Date);
      await assert.rejects(db.batch([db.prepare("INSERT INTO transport_fixture(id,value)VALUES(3,'rolled back')"), db.prepare('INSERT INTO transport_fixture(id,value)VALUES(4,NULL)')]), /D1 remote/);
      assert.equal(await d1.prepare('SELECT count(*) n FROM transport_fixture WHERE id IN(3,4)').first('n'), 0);
    });
    await t.test('authentication binds body, URL, namespace, timestamp and private credential before D1', async () => {
      for (const over of [{ secret: 'b'.repeat(64) }, { namespace: 'other' }, { url: 'https://www.vspodex.app/api/internal/d1' }, { at: Date.now() - 31000 }, { at: Date.now() + 6000 }]) {
        const r = await raw(query, over); assert.ok([403, 404].includes(r.r.status)); assert.equal(r.delta, 0);
      }
      const valid = await signed(query); const tampered = new Request(valid.url, { method: 'POST', headers: valid.headers, body: JSON.stringify({ ...query, statements: [{ sql: 'SELECT 2', params: [] }] }) });
      const response = await dispatch(tampered); assert.equal(response.status, 403); assert.equal(Number(response.headers.get('x-fixture-d1-calls')), dispatched);
      const denied = await mf.dispatchFetch(url, { method: 'POST', headers: { cookie: 'session=fixture' }, body: JSON.stringify(query) }); assert.equal(denied.status, 403);
      assert.equal(denied.headers.get('access-control-allow-origin'), null); assert.match(denied.headers.get('cache-control'), /no-store/);
      const optionsResponse = await mf.dispatchFetch(url, { method: 'OPTIONS' }); assert.equal(optionsResponse.status, 405); assert.equal(optionsResponse.headers.get('access-control-allow-origin'), null);
    });
    await t.test('invalid modes, shapes, SQL/count/bind/byte limits and malformed UTF-8 reject before D1', async () => {
      const invalid = [null, {}, { ...query, mode: 'exec' }, { ...query, statements: [] }, { ...query, statements: Array.from({ length: 101 }, () => query.statements[0]) },
        { ...query, statements: [{ sql: 'SELECT ?', params: Array(101).fill(1) }] },
        { ...query, statements: [{ sql: 'SELECT ?', params: [{ type: 'blob', data: 'not base64' }] }] },
        { ...query, statements: [{ sql: 'SELECT ?', params: ['\ud800'] }] },
        { ...query, statements: [{ sql: 'SELECT 1'.padEnd(100001, ' '), params: [] }] },
        ...['PRAGMA foreign_keys=OFF', 'CREATE TABLE bad(x)', 'BEGIN', 'COMMIT', 'DROP TABLE transport_fixture', 'SELECT 1; DELETE FROM transport_fixture', 'WITH x AS(SELECT 1) DELETE FROM transport_fixture; SELECT 2'].map(sql => ({ ...query, statements: [{ sql, params: [] }] }))];
      for (const payload of invalid) { const r = await raw(payload); assert.equal(r.r.status, 400); assert.equal(r.delta, 0); }
      const payload = JSON.stringify(query).slice(0, -1) + ',"padding":"' + 'a'.repeat(4 * 1024 * 1024) + '"}';
      // Keep the request chunked. With Content-Length, workerd can refuse
      // before Undici finishes uploading and the loopback socket can reset
      // before the client sees the 413. This also exercises the streaming cap.
      const oversized = await signed(payload);
      const big = await mf.dispatchFetch(oversized.url, {
        method: 'POST', headers: Object.fromEntries(oversized.headers), body: oversized.body, duplex: 'half',
      });
      assert.equal(big.status, 413);
      assert.equal((await big.json()).error, 'body');
      assert.equal(Number(big.headers.get('x-fixture-d1-calls')), dispatched);
      const badBytes = new Request(url, { method: 'POST', headers: (await signed(query)).headers, body: new Uint8Array([0xff]) });
      const r = await dispatch(badBytes); assert.equal(r.status, 400); assert.equal(Number(r.headers.get('x-fixture-d1-calls')), dispatched);
    });
    await t.test('SQL scanner retains semicolons in strings/comments and rejects hidden extra statements', async () => {
      assert.deepEqual((await db.prepare("/* leading ; */ SELECT ';' AS x -- ; harmless\n;").all()).results, [{ x: ';' }]);
      assert.deepEqual((await db.prepare('WITH x AS(SELECT 1 n) SELECT n FROM x').all()).results, [{ n: 1 }]);
      const before = requests;
      for (const sql of ['-- lead\nPRAGMA foreign_keys', 'SELECT 1;/*hidden*/DELETE FROM transport_fixture', 'SELECT 1;--end\nSELECT 2', 'SELECT 1 /* unterminated']) assert.throws(() => db.prepare(sql), /Invalid|runtime SQL/);
      assert.equal(requests, before);
    });
    await t.test('the actual Worker keeps public routing separate and errors reveal no private SQL', async () => {
      const response = await mf.dispatchFetch('https://staging.vspodex.app/unrelated');
      assert.equal(await response.text(), 'fixture Next response'); assert.equal(Number(response.headers.get('x-fixture-d1-calls')), dispatched);
      const apex = await mf.dispatchFetch('https://vspodex.app/unrelated', {redirect:'manual'}); assert.equal(apex.status, 308); assert.equal(apex.headers.get('location'), 'https://www.vspodex.app/unrelated');
      await d1.prepare("CREATE TRIGGER fixture_private_failure BEFORE INSERT ON transport_fixture WHEN NEW.id=900 BEGIN SELECT RAISE(ABORT,'private-provider-value');END").run();
      try { await assert.rejects(db.prepare("INSERT INTO transport_fixture(id,value)VALUES(900,'private-value')").run(), error => /D1 remote/.test(error.message) && !/private|provider/.test(error.message)); }
      finally { await d1.prepare('DROP TRIGGER fixture_private_failure').run(); }
      await d1.prepare("CREATE TRIGGER fixture_shared_denial BEFORE INSERT ON transport_fixture WHEN NEW.id=901 BEGIN SELECT RAISE(ABORT,'app_youtube_feature_shared_denied');END").run();
      try { await assert.rejects(db.prepare("INSERT INTO transport_fixture(id,value)VALUES(901,'refused')").run(), /^Error: D1_ERROR: app_youtube_feature_shared_denied: SQLITE_CONSTRAINT$/); }
      finally { await d1.prepare('DROP TRIGGER fixture_shared_denial').run(); }
      const huge = await raw({mode:'all',statements:[{sql:"WITH x AS(SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3) SELECT hex(zeroblob(750000)) AS v FROM x",params:[]}]});
      assert.equal(huge.r.status,413); assert.equal(huge.delta,1); assert.equal(huge.body.error,'result-size');
    });
    await t.test('client validation, foreign statements and invalid configuration send no request', async () => {
      const before = requests;
      for (const params of [[true], [NaN], [Infinity], [9007199254740992], [undefined], ['\ud800'], [{}]]) assert.throws(() => db.prepare('SELECT ?').bind(...params), /Invalid/);
      await assert.rejects(db.batch([remote().prepare('SELECT 1')]), /statement/);
      for (const options of [{ url: 'http://staging.vspodex.app/api/internal/d1' }, { url: url + '?x=1' }, { namespace: '' }, { secret: 'short' }, { timeoutMs: 0 }, { timeoutMs: 30001 }]) assert.throws(() => remote(options), /Invalid/);
      assert.equal(requests, before);
    });
    await t.test('response protocol/id/namespace/count/metadata and byte checks cannot report false success', async () => {
      for (const change of [b => ({ ...b, id: crypto.randomUUID() }), b => ({ ...b, namespace: 'wrong' }), b => ({ ...b, version: 99 }), b => ({ ...b, result: [] }), b => ({ ...b, result: [{ success: true, meta: {}, results: [] }] })]) {
        const broken = remote({ fetch: async (u, o) => { const response = await transport(u, o); return Response.json(change(await response.json())); } });
        await assert.rejects(broken.prepare('SELECT 1').all(), /D1 remote/);
      }
      const large = remote({ fetch: async () => new Response('x'.repeat(4 * 1024 * 1024 + 1), { headers: { 'content-type': 'application/json' } }) });
      await assert.rejects(large.prepare('SELECT 1').all(), /D1 remote/);
      let attempted = 0;
      const redirect = remote({ fetch: async (_u, opts) => { attempted++; assert.equal(opts.redirect, 'error'); assert.equal(opts.credentials, 'omit'); return new Response(null, { status: 307, headers: { location: 'https://example.invalid/' } }); } });
      await assert.rejects(redirect.prepare('SELECT 1').all(), /D1 remote/); assert.equal(attempted, 1);
    });
    await t.test('lost and late responses retain a committed write without automatic retry', async () => {
      let attempted = 0;
      const lost = remote({ fetch: async (u, opts) => { attempted++; await transport(u, opts); throw Error('fixture lost response'); } });
      await assert.rejects(lost.prepare("INSERT INTO transport_fixture(id,value)VALUES(5,'once')").run(), /D1 remote/); assert.equal(attempted, 1);
      assert.equal(await d1.prepare('SELECT count(*) FROM transport_fixture WHERE id=5').first('count(*)'), 1);
      const late = remote({ timeoutMs: 30, fetch: async (u, opts) => { attempted++; const response = await transport(u, opts); await sleep(70); return response; } });
      await assert.rejects(late.prepare("INSERT INTO transport_fixture(id,value)VALUES(6,'late')").run(), /D1 remote/); await sleep(100);
      assert.equal(attempted, 2); assert.equal(await d1.prepare('SELECT count(*) FROM transport_fixture WHERE id=6').first('count(*)'), 1);
      const ac = new AbortController(); ac.abort(); const stopped = remote({ signal: ac.signal }); const before = requests;
      await assert.rejects(stopped.prepare('SELECT 1').all(), /D1 remote|abort/i); assert.equal(requests, before);
    });
    // Worker request meter (R6): an observer per HTTPS attempt, after it settles. It never
    // changes a result, never resends, and validation that sends nothing observes nothing.
    await t.test('onDispatch reports each attempt once after it settles, including a lost response, and never resends', async () => {
      const seen = [], bodies = [];
      const counted = async (u, opts) => { bodies.push(Buffer.byteLength(opts.body)); return transport(u, opts); };
      const observed = remote({ fetch: counted, onDispatch: e => seen.push(e) });
      assert.deepEqual((await observed.prepare('SELECT 1 AS n').all()).results, [{ n: 1 }]);
      const pair = await observed.batch([observed.prepare('SELECT 1 AS n'), observed.prepare('SELECT ? AS n').bind(2)]);
      assert.deepEqual(pair.map(r => r.results[0].n), [1, 2]);
      assert.deepEqual(seen.map(({ ms, ...e }) => e), [{ mode: 'all', statements: 1, bytes: bodies[0], ok: true }, { mode: 'batch', statements: 2, bytes: bodies[1], ok: true }]);
      assert.ok(seen.every(e => Number.isFinite(e.ms) && e.ms >= 0));
      let attempted = 0;
      const lost = remote({ onDispatch: e => seen.push(e), fetch: async (u, opts) => { attempted++; await transport(u, opts); throw Error('fixture lost response'); } });
      await assert.rejects(lost.prepare("INSERT INTO transport_fixture(id,value)VALUES(7,'observed')").run(), /D1 remote operation failed; outcome may have committed/);
      assert.equal(attempted, 1); assert.equal(seen.length, 3); assert.equal(seen[2].mode, 'run'); assert.equal(seen[2].ok, false);
      assert.equal(await d1.prepare('SELECT count(*) AS n FROM transport_fixture WHERE id=7').first('n'), 1);
      const rejected = remote({ onDispatch: e => seen.push(e), fetch: async (u, opts) => { const r = await transport(u, opts); return Response.json({ ...(await r.json()), id: crypto.randomUUID() }); } });
      await assert.rejects(rejected.prepare('SELECT 1').all(), /D1 remote/); assert.equal(seen.length, 4); assert.equal(seen[3].ok, false);
      for (const onDispatch of [() => { throw Error('observer failed'); }, async () => { throw Error('async observer failed'); }]) {
        let sent = 0;
        const throwing = remote({ onDispatch, fetch: async (u, opts) => { sent++; return transport(u, opts); } });
        assert.deepEqual((await throwing.prepare('SELECT 3 AS n').all()).results, [{ n: 3 }]);
        const lostToo = remote({ onDispatch, fetch: async (u, opts) => { sent++; await transport(u, opts); throw Error('fixture lost response'); } });
        await assert.rejects(lostToo.prepare("INSERT INTO transport_fixture(id,value)VALUES(8,'once')").run(), /D1 remote operation failed; outcome may have committed/);
        await new Promise(setImmediate);
        assert.equal(await d1.prepare('SELECT count(*) AS n FROM transport_fixture WHERE id=8').first('n'), 1);
        assert.equal(sent, 2, 'one attempt each; the observer failure never triggers a resend');
        await d1.prepare('DELETE FROM transport_fixture WHERE id=8').run();
      }
      const before = seen.length, sentBefore = requests;
      assert.throws(() => observed.prepare('PRAGMA foreign_keys'), /Invalid/);
      await assert.rejects(observed.batch([remote().prepare('SELECT 1')]), /statement/);
      const ac = new AbortController(); ac.abort();
      await assert.rejects(remote({ signal: ac.signal, onDispatch: e => seen.push(e) }).prepare('SELECT 1').all(), /D1 remote|abort/i);
      assert.equal(seen.length, before, 'no attempt, no observation'); assert.equal(requests, sentBefore);
    });
    await t.test('native admission uses the connection before actual client dispatch and loses authority on response loss', async () => {
      const day = runtime.youtubeQuotaDay();
      await d1.prepare("INSERT INTO public__youtube_status_control(id,mode,generation,strict_since,entered_at)VALUES(1,'fast',6,?,?)").bind(day, new Date().toISOString().replace(/\.(\d{3})Z$/, '.$1000Z')).run();
      let http = 0;
      const makeClient = binding => new runtime.YouTubeClient({ apiKeys: ['fixture-key001'], beforeRequest: runtime.createYouTubeAdmission(binding, 60000), requireAdmission: true, fetch: async () => { http++; assert.equal(await d1.prepare('SELECT ordinary FROM public__youtube_admission_day WHERE usage_date=?').bind(day).first('ordinary'), 1); return Response.json({ items: [] }); } });
      const actual = makeClient(db); await actual.callJson(actual.buildUrl('/videos', {}), 'videos.list'); assert.equal(http, 1);
      const lost = makeClient(remote({ fetch: async (u, opts) => { await transport(u, opts); throw Error('lost admission response'); } }));
      await assert.rejects(lost.callJson(lost.buildUrl('/videos', {}), 'videos.list'), /D1 remote/);
      assert.equal(http, 1); assert.equal(await d1.prepare('SELECT ordinary FROM public__youtube_admission_day WHERE usage_date=?').bind(day).first('ordinary'), 2);
    });
    await t.test('disabled or unconfigured endpoint does not execute D1', async () => {
      for (const change of [{D1_WORKER_ENABLED:'0'}, {D1_WORKER_SECRET:''}, {D1_WORKER_NAMESPACE:''}, {noBinding:true}]) {
        const {noBinding,...vars}=change;
        await mf.setOptions({ ...convertV4MiniflareOptions({ ...options, workers: [{ ...options.workers[0], d1Databases:noBinding?{}:options.workers[0].d1Databases, bindings: { ...options.workers[0].bindings, ...vars } }] }), telemetry: { enabled: false } });
        const r = await dispatch(await signed(query)); assert.equal(r.status,change.D1_WORKER_ENABLED==='0'?404:503); assert.equal(r.headers.get('x-fixture-d1-calls'), '0');
      }
    });
    t.diagnostic(JSON.stringify({ case: 'local-remote-connection', requests, sentBytes, receivedBytes, hostedRequests: 0 }));
  } finally { await mf?.dispose(); rmSync(dir, { recursive: true, force: true }); }
});
