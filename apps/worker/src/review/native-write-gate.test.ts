import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { D1_CATALOG_HASH, POSTGRES_TEXT_PROFILE } from '@tsukimi/db/d1';
import { createD1WorkerRuntime } from '../lib/d1-worker-runtime';
import { createCorrectionHandler } from './http';
import { createCursorReviewerHandler } from './cursor-http';
import { createScheduledReviewerHandler } from './scheduled-http';
import { createNativeReviewStore } from './store-native';
import { createNativeCursorReviewer } from './cursor-native';
import { createNativeScheduledReviewer } from './scheduled-native';
import { CURSOR_REVIEW_PROTOCOL, CursorReportOnly } from './cursor-contracts';
import { SCHEDULED_REVIEW_PROTOCOL } from './scheduled-contracts';
import { toolDefinitions } from './contracts';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const token = 't'.repeat(48);
const base = { textProfile: POSTGRES_TEXT_PROFILE.id, catalogHash: D1_CATALOG_HASH, snapshotId: 'fixture' };
const ok = (results: unknown[]) => ({ success: true, results, meta: { changes: 0 } });

/** Counts every statement prepared or executed. Only correction admission is
 * answered (admitted); every other execution fails like an unreachable D1. */
function fakeD1() {
  const counts = { prepared: 0, executed: 0, admissions: 0 };
  const refuse = async () => { counts.executed++; throw new Error('fixture D1 refuses work'); };
  const statement = (sql: string): Record<string, unknown> => ({ sql, bind: () => statement(sql), all: refuse, run: refuse, first: refuse, raw: refuse });
  const binding = {
    prepare: (sql: string) => { counts.prepared++; return statement(sql); },
    batch: async (list: { sql: string }[]) => {
      counts.executed++;
      // A fenced corrections batch opens with the marker statement and ends with the fence.
      const at = list[0]?.sql.includes('app_correction_begin') ? 1 : 0;
      if (list[at]?.sql.includes('app_correction_admission')) {
        counts.admissions++;
        // Like D1, one result per statement, marker and fence included.
        return list.map((_, i) => i === at + 1 ? ok([{ admission: JSON.stringify({ admitted: true, policy: 'durable-separate-v1' }) }]) : ok([]));
      }
      throw new Error('fixture D1 refuses work');
    },
  };
  return { binding: binding as never, counts };
}

const servers: http.Server[] = [];
afterEach(async () => { for (const server of servers.splice(0)) await new Promise(resolve => server.close(resolve)); });
async function listen(handle: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>) {
  const server = http.createServer(handle);
  servers.push(server);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
const post = (url: string, body: unknown, headers: Record<string, string> = {}) => fetch(url, {
  method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

/** The three D1 endpoints exactly as serve composes them from the runtime. */
async function endpoints(reviewWrites?: string) {
  const { binding, counts } = fakeD1();
  const runtime = createD1WorkerRuntime(binding, { ...base, ...(reviewWrites === undefined ? {} : { reviewWrites }) });
  const corrections = await listen(createCorrectionHandler({ token, dispatch: runtime.corrections }).handle);
  const cursor = await listen(createCursorReviewerHandler({ token, store: runtime.batchReviewer }).handle);
  const scheduled = await listen(createScheduledReviewerHandler({ token, store: runtime.scheduledReviewer }).handle);
  const tool = async (name: string, args: unknown) => {
    const response = await post(corrections, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      { accept: 'application/json, text/event-stream' });
    expect(response.status).toBe(200);
    return ((await response.json()) as { result: { isError?: boolean; content: { text: string }[] } }).result;
  };
  const review = async (kind: 'cursor' | 'scheduled', operation: string, args: Record<string, unknown> = {}) => {
    const response = await post(kind === 'cursor' ? `${cursor}/internal/cursor-review` : `${scheduled}/internal/scheduled-review`,
      { protocol: kind === 'cursor' ? CURSOR_REVIEW_PROTOCOL : SCHEDULED_REVIEW_PROTOCOL, operation, ...args });
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  };
  return { runtime, counts, tool, review };
}

const host = { stream_id: id(1), host_revision: 'a'.repeat(32), reason: 'Verified synthetic evidence' };
const member = { stream_id: id(1), expected_event_id: null, expected_added_reason: null, expected_added_at: null };
const correctionWrites: [string, unknown][] = [
  ['review_twitch_live', { ...host, external_streamer_id: id(2), broadcast_id: '123', broadcaster_id: '456', handle: 'fixture',
    started_at: '2026-10-02T00:00:00Z', observed_at: '2026-10-02T00:01:00Z', expected_updated_at: null, title: null, thumbnail_url: null }],
  ['review_classification', { ...host, expected_revision: 'b'.repeat(32), value: { stream_type: 'game', game_canonical: null, resolved_topic_slug: null } }],
  ['review_collaborator', { ...host, raw_name: 'Guest', expected: null, value: { matched_channel_id: null, external_streamer_id: id(2), review_status: 'approved' } }],
  ['review_event_membership', { ...host, expected: { expected_event_id: null, expected_added_reason: null, expected_added_at: null }, event_id: id(3) }],
  ['review_create_event', { reason: 'Verified synthetic evidence', event: { id: id(3), slug: 'fixture-team', title: 'Fixture',
    event_tag: 'FixtureT1', starts_at: null, ends_at: null }, members: [member] }],
  ['review_external_identity', { action: 'approve', reason: 'Verified synthetic evidence', external_streamer_id: id(2) }],
  ['review_hide_stream', { ...host, hidden_reason: 'upstream_gone' }],
  ['review_alert', { key: 'fixture', severity: 'warning', message: 'Synthetic alert' }],
  ['review_restore_stream', { stream_id: id(1), reason: 'Verified synthetic evidence' }],
  ['review_event_metadata', { event_id: id(3), reason: 'Verified synthetic evidence', expected_revision: 'a'.repeat(32), value: { description: { en: 'Fixture' }, banner_hidden: false } }],
  ['review_tournament_roster', { action: 'upsert', tag: 'ltk', team: 'Fixture Crown', tier: 'NEXT', reason: 'Verified synthetic evidence',
    aliases: ['FC NEXT'], members: [{ name: 'Fixture', role: 'TOP' }], sources: ['https://example.com/ltk'] }],
];
const owner = { batch_id: id(7), owner_id: id(6) };
const mutation = { table: 'stream_classification', operation: 'update', key: { stream_id: id(1) }, values: { stream_type: 'game' }, expected: { stream_type: 'other' } };
const event = { id: id(3), slug: 'fixture-team', title: 'Fixture', detection_method: 'collab_overlap' };
const evidence = { host_id: id(1), external_id: id(2), broadcaster_id: '456', handle: 'fixture', broadcast_id: '123',
  started_at: '2026-10-02T00:00:00Z', observed_at: '2026-10-02T00:01:00Z', expected_updated_at: null, title: null, thumbnail_url: null };
const reviewerWrites: Record<'cursor' | 'scheduled', [string, Record<string, unknown>][]> = {
  cursor: [['mutate', { ...owner, mutations: [mutation] }], ['create_event', { ...owner, event, members: [member] }], ['upsert_twitch', { ...owner, evidence }]],
  scheduled: [['mutate', { mutations: [mutation] }], ['create_event', { event, members: [member] }], ['upsert_twitch', { evidence }]],
};
const closed: [string | undefined, 'off' | 'invalid'][] = [[undefined, 'off'], ['', 'off'], ['off', 'off'],
  ['ON', 'invalid'], ['On', 'invalid'], ['true', 'invalid'], ['1', 'invalid'], ['yes', 'invalid'], ['write', 'invalid'], [' on', 'invalid'], ['on ', 'invalid'],
  ['Report-Only', 'invalid'], ['report_only', 'invalid'], ['report-only ', 'invalid']];

describe('native reviewer writes in D1 mode', () => {
  it('covers every correction tool that is not read-only', () => {
    expect(correctionWrites.map(([name]) => name).sort())
      .toEqual(toolDefinitions.filter(tool => !tool.annotations.readOnlyHint).map(tool => tool.name).sort());
  });

  it.each(closed)('REVIEW_NATIVE_WRITES=%j refuses every reviewer write before any D1 statement', async (value, writes) => {
    const { runtime, counts, tool, review } = await endpoints(value);
    for (const kind of ['cursor', 'scheduled'] as const) {
      const capabilities = await review(kind, 'capabilities');
      expect(capabilities.status).toBe(200);
      expect(capabilities.body.result).toMatchObject({ storage: 'd1', mode: 'report-only', ready: false });
    }
    const capabilities = await tool('review_capabilities', {});
    expect(JSON.parse(capabilities.content[0]!.text)).toMatchObject({ storage: 'd1', read_only: 'on', ready: false });
    const before = { ...counts };
    for (const kind of ['cursor', 'scheduled'] as const) {
      for (const [operation, args] of reviewerWrites[kind]) {
        expect(await review(kind, operation, args)).toEqual({ status: 403, body: { error: 'review_report_only' } });
      }
    }
    for (const [name, args] of correctionWrites) {
      expect(await tool(name, args)).toEqual({ isError: true, content: [{ type: 'text', text: 'writer_unavailable' }] });
    }
    expect(counts).toEqual(before);
    expect(runtime.reviewerStatus()).toEqual({ writes, ready: false });
  });

  it('REVIEW_NATIVE_WRITES=report-only makes batch and scheduled reviewers ready while every write stays refused', async () => {
    const { runtime, counts, tool, review } = await endpoints('report-only');
    for (const kind of ['cursor', 'scheduled'] as const) {
      expect((await review(kind, 'capabilities')).body.result).toMatchObject({ storage: 'd1', mode: 'report-only', ready: true });
    }
    // A Grok correction writer is ready only when it can write, as on PostgreSQL.
    expect(JSON.parse((await tool('review_capabilities', {})).content[0]!.text)).toMatchObject({ storage: 'd1', read_only: 'on', ready: false });
    const before = { ...counts };
    for (const kind of ['cursor', 'scheduled'] as const) {
      for (const [operation, args] of reviewerWrites[kind]) {
        expect(await review(kind, operation, args)).toEqual({ status: 403, body: { error: 'review_report_only' } });
      }
    }
    for (const [name, args] of correctionWrites) {
      expect(await tool(name, args)).toEqual({ isError: true, content: [{ type: 'text', text: 'writer_unavailable' }] });
    }
    expect(counts).toEqual(before);
    expect(runtime.reviewerStatus()).toEqual({ writes: 'report-only', ready: true });
  });

  it('reads stay dispatched to D1 while writes are closed', async () => {
    const { counts, tool, review } = await endpoints();
    let before = counts.executed;
    expect((await review('scheduled', 'scope')).status).toBe(500);
    expect(counts.executed).toBeGreaterThan(before);
    before = counts.executed;
    const read = await review('cursor', 'read', { ...owner, query: { table: 'stream', columns: ['id'], where: [{ column: 'id', op: 'eq', value: id(1) }] } });
    expect(read.status).toBe(500);
    expect(counts.executed).toBeGreaterThan(before);
    before = counts.executed;
    const snapshot = await tool('review_snapshot', { stream_id: id(1) });
    expect(snapshot.content[0]!.text).not.toBe('writer_unavailable');
    expect(counts.executed - before).toBeGreaterThan(1);
  });

  it('REVIEW_NATIVE_WRITES=on reports ready and sends every write to the native writer as today', async () => {
    const { runtime, counts, tool, review } = await endpoints('on');
    for (const kind of ['cursor', 'scheduled'] as const) {
      expect((await review(kind, 'capabilities')).body.result).toMatchObject({ storage: 'd1', mode: 'write', ready: true });
      for (const [operation, args] of reviewerWrites[kind]) {
        const before = counts.executed;
        expect(await review(kind, operation, args)).toEqual({ status: 500, body: { error: 'review_outcome_unknown; verify state before any future attempt' } });
        expect(counts.executed).toBe(before + 1);
      }
    }
    expect(JSON.parse((await tool('review_capabilities', {})).content[0]!.text)).toMatchObject({ storage: 'd1', read_only: 'off', ready: true });
    expect(runtime.reviewerStatus()).toEqual({ writes: 'on', ready: true });
  });

  // review_alert writes no D1 row (it posts to the reviewer webhook), so it has no D1 lane to inhibit.
  it.each(correctionWrites.filter(([name]) => name !== 'review_alert'))('isolated native %s dispatch preserves writer routing and an unknown inhibits the original lane', async (name,args) => {
    const {counts,tool} = await endpoints('on'),before={...counts};
    expect(await tool(name,args)).toEqual({isError:true,content:[{type:'text',text:'writer_unknown; verify current state'}]});
    expect(counts.admissions).toBe(before.admissions+1);expect(counts.executed).toBeGreaterThan(before.executed+1);
    const settled={...counts};expect(await tool(name,args)).toEqual({isError:true,content:[{type:'text',text:'writer_unknown; verify current state'}]});expect(counts).toEqual(settled);
  });

  it('each native factory is closed unless trusted composition selects write mode', async () => {
    const { binding, counts } = fakeD1();
    expect(() => createNativeReviewStore(binding, { mode: 'admin' as never })).toThrow('Invalid correction reviewer mode');
    expect(() => createNativeCursorReviewer(binding, { mode: 'admin' as never })).toThrow();
    expect(() => createNativeScheduledReviewer(binding, { mode: 'admin' as never })).toThrow();
    const corrections = createNativeReviewStore(binding), cursor = createNativeCursorReviewer(binding), scheduled = createNativeScheduledReviewer(binding);
    expect(await cursor.call({ protocol: CURSOR_REVIEW_PROTOCOL, operation: 'capabilities' })).toMatchObject({ mode: 'report-only', ready: false });
    expect(await scheduled.call({ protocol: SCHEDULED_REVIEW_PROTOCOL, operation: 'capabilities' })).toMatchObject({ mode: 'report-only', ready: false });
    const before = { ...counts };
    for (const [operation, args] of reviewerWrites.cursor) {
      await expect(cursor.call({ protocol: CURSOR_REVIEW_PROTOCOL, operation, ...args } as never)).rejects.toBeInstanceOf(CursorReportOnly);
    }
    for (const [operation, args] of reviewerWrites.scheduled) {
      await expect(scheduled.call({ protocol: SCHEDULED_REVIEW_PROTOCOL, operation, ...args } as never)).rejects.toBeInstanceOf(CursorReportOnly);
    }
    for (const [name, args] of correctionWrites) await expect(corrections.call(name as never, args)).rejects.toThrow('writer_unavailable');
    expect(counts).toEqual(before);
    const open = createNativeReviewStore(binding, { mode: 'write' });
    expect(await open.call('review_capabilities', {})).toMatchObject({ read_only: 'off', ready: true });
    expect(await createNativeCursorReviewer(binding, { mode: 'write' }).call({ protocol: CURSOR_REVIEW_PROTOCOL, operation: 'capabilities' }))
      .toMatchObject({ mode: 'write', ready: true });
  });

  it('batch and scheduled factories can be ready in report-only mode without opening a write', async () => {
    const { binding, counts } = fakeD1();
    expect(() => createNativeCursorReviewer(binding, { ready: 'yes' as never })).toThrow('Invalid Cursor reviewer readiness');
    expect(() => createNativeScheduledReviewer(binding, { ready: 1 as never })).toThrow('Invalid scheduled reviewer readiness');
    const cursor = createNativeCursorReviewer(binding, { mode: 'report-only', ready: true });
    const scheduled = createNativeScheduledReviewer(binding, { mode: 'report-only', ready: true });
    expect(await cursor.call({ protocol: CURSOR_REVIEW_PROTOCOL, operation: 'capabilities' })).toMatchObject({ mode: 'report-only', ready: true });
    expect(await scheduled.call({ protocol: SCHEDULED_REVIEW_PROTOCOL, operation: 'capabilities' })).toMatchObject({ mode: 'report-only', ready: true });
    const before = { ...counts };
    for (const [operation, args] of reviewerWrites.cursor) {
      await expect(cursor.call({ protocol: CURSOR_REVIEW_PROTOCOL, operation, ...args } as never)).rejects.toBeInstanceOf(CursorReportOnly);
    }
    for (const [operation, args] of reviewerWrites.scheduled) {
      await expect(scheduled.call({ protocol: SCHEDULED_REVIEW_PROTOCOL, operation, ...args } as never)).rejects.toBeInstanceOf(CursorReportOnly);
    }
    expect(counts).toEqual(before);
  });
});
