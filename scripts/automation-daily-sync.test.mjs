import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assessExternalChips, compact, decodeIncident, encodeIncident, notificationDecision, PROTOCOL, resolutionComment, revision, validateEntry, validateNotification } from './automation-daily-sync.mjs';
const now = '2026-09-11T03:10:00.000Z';
const ms = Date.parse(now);
const sid = '12345678-1234-4234-8234-123456789abc';
const person = '12345678-1234-4234-8234-123456789abd';
const make = (overrides = {}) => ({ key: `${sid}|classification|-`, revision: revision({ title: 'same', thumb: 'bytes' }), status: 'verified', observed_at: '2026-09-11T03:00:00Z', valid_until: '2026-09-11T04:00:00Z', value: { stream_type: 'watchalong' }, evidence: 'Fixture only; no production observation.', ...overrides });
const body = (entries = [], more = {}) => ({ protocol: PROTOCOL, day: '2026-09-11', keeper: 'grok-bot:tsukimi-next-full-sweep', compacted_count: 0, last_comment_id: null, updated_at: now, entries, omitted: 0, ...more });
const comment = (id, entries, run_id = `run-${id}`) => ({ id, body: JSON.stringify({ protocol: PROTOCOL, run_id, entries }) });
const run = (comments, more = {}) => compact({ body: body(), day: '2026-09-11', now, total: comments.length, page: 1, comments, ...more });
const incident = (more = {}) => ({ key: `fixture-incident:${sid}`, condition: revision({ platform: 'twitch', video_id: '2870300561', status: 'live', expires_at: '2026-09-11T02:00:00Z' }), state: 'open', observed_at: '2026-09-11T03:00:00Z', ...more });
const noticeComment = (id, notifications, entries = []) => ({ id, body: JSON.stringify({ protocol: PROTOCOL, run_id: `run-${id}`, entries, notifications }) });
const observe = (more = {}) => incident({ observed_at: now, ...more });

test('effective external chip checks distinguish harmless rows from actual missing/wrong links', () => {
  const check = (more) => assessExternalChips({ now, checks: [{ stream_id: sid, external_streamer_id: person,
    identity_review_status: 'approved', linked_row_count: 1, observed_at: now, intent: 'ensure_present', ...more }] })[0];
  assert.equal(check({ identity_review_status: 'rejected', intent: 'ensure_absent' }).actionable, false, 'niccori/Vspo77/Genshin identities are filtered already');
  assert.equal(check({ intent: 'deduplicate', linked_row_count: 2 }).eligible_chip_count, 1, 'DubsteP/Tanuki aliases produce one candidate');
  assert.equal(check({ intent: 'deduplicate', linked_row_count: 2 }).actionable, false);
  assert.equal(check({ intent: 'change_row_status' }).actionable, false);
  assert.equal(check({ intent: 'ensure_absent' }).reason, 'effective-link-removal-required', 'a truly wrong approved participant remains actionable');
  assert.equal(check({ linked_row_count: 0 }).reason, 'verified-link-required');
  assert.equal(check({ identity_review_status: 'rejected' }).reason, 'identity-approval-required', 'a missing desired chip cannot be called correct merely because identity is rejected');
  assert.throws(() => check({ observed_at: '2026-09-11T03:00:00Z' }), /stale/);
  assert.throws(() => check({ external_streamer_id: 'nickname' }), /Invalid/);
  assert.throws(() => check({ linked_row_count: -1 }), /Invalid/);
});

test('same stream/facet/identity deduplicates across runs without renewing TTL', () => {
  const old = make();
  const again = make({ status: 'applied', observed_at: '2026-09-11T03:09:00Z', valid_until: '2026-09-11T04:09:00Z' });
  const result = run([comment(1, [old]), comment(2, [again])]);
  assert.equal(result.duplicates, 1);
  const [saved] = JSON.parse(result.body).entries;
  assert.equal(saved.observed_at, old.observed_at);
  assert.equal(saved.valid_until, old.valid_until);
  assert.equal(saved.source_comment_id, 1);
  assert.equal(result.entries, 1);
});

test('different streams or identities never deduplicate', () => {
  const e = make({ key: `${sid}|identity|${person}` });
  const result = run([comment(1, [e, { ...e, key: `${person}|identity|${person}` }, { ...e, key: `${sid}|identity|${sid}` }])]);
  assert.equal(result.entries, 3);
  assert.equal(result.duplicates, 0);
});

test('abbreviated IDs, counter revisions, malformed fields and long/future TTLs fail closed', () => {
  const cases = [
    { key: '6df1ff5c|classification|-' }, { revision: '1' }, { revision: 1 }, { value: 'approved' },
    { observed_at: '2026-09-11T03:11:00Z' }, { valid_until: '2026-09-12T03:00:00Z' },
    { observed_at: '2026-02-31T03:00:00Z' }, { evidence: '' },
    { key: `${sid}|availability|${person}`, status: 'disputed', valid_until: '2026-09-11T03:19:00Z' },
  ];
  for (const fields of cases) assert.equal(validateEntry(make(fields), ms), null, JSON.stringify(fields));
  const malformed = make(); delete malformed.revision;
  assert.equal(validateEntry(malformed, ms), null);
});

test('changed evidence conflicts unless explicitly superseded; no last-comment-wins', () => {
  const old = make();
  const changed = make({ revision: revision({ title: 'changed' }), value: { stream_type: 'gameplay' }, observed_at: '2026-09-11T03:08:00Z' });
  const conflict = run([comment(1, [old]), comment(2, [changed])]);
  assert.equal(JSON.parse(conflict.body).entries[0].status, 'disputed');
  assert.equal(conflict.conflicts, 1);
  const corrected = run([comment(1, [old]), comment(2, [{ ...changed, supersedes: old.revision }])]);
  assert.equal(JSON.parse(corrected.body).entries[0].value.stream_type, 'gameplay');
});

test('pending worker requires a real attempt and minimum cooldown', () => {
  const e = make({ key: `${sid}|worker|${person}`, status: 'pending_worker', valid_until: '2026-09-11T03:20:00Z' });
  assert.equal(validateEntry(e, ms), null);
  assert.ok(validateEntry({ ...e, worker_attempt_at: '2026-09-11T02:55:00Z', recheck_after: '2026-09-11T03:15:00Z' }, ms));
  assert.equal(validateEntry({ ...e, worker_attempt_at: '2026-09-11T02:55:00Z', recheck_after: '2026-09-11T03:14:59Z' }, ms), null);
});

test('readers can incorporate a complete pending page immediately', () => {
  const comments = [{ id: 1, body: 'setup' }, { id: 2, body: 'setup' }, comment(3, [make()])];
  const result = run(comments, { body: body([], { compacted_count: 2, last_comment_id: 2 }) });
  assert.equal(result.pending, false);
  assert.equal(result.compacted_count, 3);
  assert.equal(result.entries, 1);
});

test('page boundary validates the separate anchor, truncation and remaining backlog', () => {
  const comments = Array.from({ length: 5 }, (_, i) => ({ id: i + 6, body: 'setup' }));
  const options = { body: body([], { compacted_count: 5, last_comment_id: 5 }), total: 12, page: 2 };
  assert.throws(() => run(comments, options), /anchor/);
  assert.throws(() => run(comments.slice(1), { ...options, anchor: { position: 5, id: 5 } }), /Truncated/);
  const result = run(comments, { ...options, anchor: { position: 5, id: 5 } });
  assert.equal(result.compacted_count, 10);
  assert.equal(result.pending, true);
  assert.equal(result.last_comment_id, 10);
});

test('legacy claims are discarded on verified migration; malformed comments advance only the cursor', () => {
  const legacy = body([{ subject: '6df1ff5c', rev: 1 }], { protocol: 'tsubaki-daily-sync/v1', compacted_count: 3, last_comment_id: 3 });
  assert.throws(() => run([], { body: legacy, total: 3 }), /verified anchor/);
  const result = run([], { body: legacy, total: 3, anchor: { position: 3, id: 3 } });
  assert.equal(result.entries, 0);
  assert.equal(JSON.parse(result.body).protocol, PROTOCOL);
  const bad = run([{ id: 1, body: JSON.stringify({ protocol: 'tsubaki-daily-sync/v1', changes: [{ stream: '6df1ff5c' }] }) }, { id: 2, body: 'x'.repeat(2049) }, { id: 3, body: 'null' }]);
  assert.equal(bad.entries, 0);
  assert.equal(bad.compacted_count, 3);
  assert.equal(bad.rejected, 3);
});

test('entry-count, UTF-8 body limit and idle no-write are enforced', () => {
  const records = Array.from({ length: 10 }, (_, i) => make({ key: `${sid.slice(0, -1)}${i}|classification|-`, evidence: '日本語'.repeat(25) }));
  const comments = Array.from({ length: 5 }, (_, i) => comment(i + 1, records.slice(i * 2, i * 2 + 2)));
  const result = run(comments);
  assert.ok(result.entries <= 6);
  assert.ok(Buffer.byteLength(result.body, 'utf8') <= 3072);
  assert.ok(JSON.parse(result.body).omitted >= 4);
  const idle = compact({ body: JSON.parse(result.body), day: '2026-09-11', now: '2026-09-11T03:11:00.000Z', total: 5 });
  assert.equal(idle.changed, false);
  assert.equal(idle.body, undefined);
});

test('revision is key-order stable and changes with evidence; CLI rejects oversized input', () => {
  assert.equal(revision({ a: 1, b: 2 }), revision({ b: 2, a: 1 }));
  assert.notEqual(revision({ thumb: 'one' }), revision({ thumb: 'two' }));
  const tool = fileURLToPath(new URL('./automation-daily-sync.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [tool], { input: 'x'.repeat(65537), encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /64 KiB/);
});

test('acknowledgement survives expired evidence without suppressing a fresh investigation', () => {
  const expired = make({ status: 'unresolved', valid_until: '2026-09-11T03:20:00Z' });
  const receipt = incident({ notified_at: '2026-09-11T03:01:00Z' });
  const first = run([noticeComment(1, [receipt], [expired])]);
  const later = '2026-09-11T03:40:00Z';
  const saved = compact({ body: first.body, day: '2026-09-11', now: later, total: 1, observations: [observe({ observed_at: later })] });
  const state = JSON.parse(saved.body);
  assert.deepEqual(state.entries, []);
  assert.equal(state.notifications[0].notified_at, receipt.notified_at);
  assert.equal(state.notifications[0].observed_at, receipt.observed_at);
  assert.deepEqual(saved.notification_decisions[0], { key: receipt.key, condition: receipt.condition, should_notify: false, record_needed: false, reason: 'already-notified' });
  const idle = compact({ body: state, day: '2026-09-11', now: '2026-09-11T04:10:00Z', total: 1, observations: [observe({ observed_at: '2026-09-11T04:10:00Z' })] });
  assert.equal(idle.changed, false);
  assert.equal(idle.body, undefined);
});

test('changed actual condition permits notification; thumbnail revision alone does not', () => {
  const receipt = incident({ notified_at: '2026-09-11T03:01:00Z', source_comment_id: 1 });
  assert.equal(notificationDecision(receipt, observe(), ms).should_notify, false);
  const changed = observe({ condition: revision({ platform: 'twitch', video_id: 'new-stream', status: 'live', expires_at: '2026-09-11T03:00:00Z' }) });
  assert.equal(notificationDecision(receipt, changed, ms).reason, 'condition-changed');
  assert.equal(notificationDecision(receipt, changed, ms).should_notify, true);
  const result = run([comment(1, [make({ revision: revision({ thumb: 'changed bytes' }) })])], { body: body([], { notifications: [receipt] }), observations: [observe()] });
  assert.equal(result.entries, 1);
  assert.equal(result.notification_decisions[0].should_notify, false);
});

test('verified resolution clears acknowledgement and a later same-condition recurrence can notify', () => {
  const first = incident({ notified_at: '2026-09-11T03:01:00Z' });
  const resolved = incident({ state: 'resolved', observed_at: '2026-09-11T03:05:00Z' });
  const result = run([noticeComment(1, [first]), noticeComment(2, [resolved])], { observations: [observe()] });
  assert.equal(JSON.parse(result.body).notifications[0].notified_at, undefined);
  assert.equal(result.notification_decisions[0].reason, 'recurred');
  assert.equal(result.notification_decisions[0].should_notify, true);
  const recurrence = incident({ observed_at: '2026-09-11T03:07:00Z' });
  const reordered = run([noticeComment(1, [first]), noticeComment(2, [resolved]), noticeComment(3, [recurrence]), noticeComment(4, [first])], { observations: [observe()] });
  assert.equal(JSON.parse(reordered.body).notifications[0].notified_at, undefined, 'late receipt from prior episode cannot acknowledge recurrence');
  assert.equal(reordered.notification_decisions[0].should_notify, true);
  const repaired = notificationDecision(first, observe({ state: 'resolved' }), ms);
  assert.equal(repaired.should_notify, false);
  assert.equal(repaired.record_needed, true);
  const newReceipt = incident({ observed_at: '2026-09-11T03:07:00Z', notified_at: '2026-09-11T03:08:00Z' });
  const delayedResolution = run([noticeComment(1, [first]), noticeComment(2, [newReceipt]), noticeComment(3, [resolved])], { observations: [observe()] });
  assert.equal(delayedResolution.notification_decisions[0].reason, 'already-notified', 'older delayed resolution cannot erase a newer actual receipt');
  assert.equal(JSON.parse(delayedResolution.body).notifications[0].observed_at, newReceipt.observed_at);
});

test('same-condition repeated log records do not refresh acknowledgement timestamps', () => {
  const first = incident({ notified_at: '2026-09-11T03:01:00Z' });
  const result = run([noticeComment(1, [first]), noticeComment(2, [observe()])]);
  const [saved] = JSON.parse(result.body).notifications;
  assert.equal(saved.observed_at, first.observed_at);
  assert.equal(saved.notified_at, first.notified_at);
  assert.equal(saved.source_comment_id, 1);
});

test('uncertain delivery is not acknowledged or automatically retried; confirmed receipt resolves uncertainty', () => {
  const attempt = incident({ attempted_at: '2026-09-11T03:01:00Z' });
  const result = run([noticeComment(1, [attempt])], { observations: [observe()] });
  assert.equal(JSON.parse(result.body).notifications[0].notified_at, undefined);
  assert.equal(result.notification_decisions[0].should_notify, false);
  assert.equal(result.notification_decisions[0].reason, 'delivery-unconfirmed');
  const confirmed = { ...attempt, notified_at: '2026-09-11T03:01:30Z' };
  const verified = run([noticeComment(1, [attempt]), noticeComment(2, [confirmed])], { observations: [observe()] });
  assert.equal(verified.notification_decisions[0].reason, 'already-notified');
  assert.equal(JSON.parse(verified.body).notifications[0].source_comment_id, 2);
  const inconsistent = run([noticeComment(1, [attempt]), noticeComment(2, [incident({ notified_at: '2026-09-11T03:00:30Z' })])], { observations: [observe()] });
  assert.equal(inconsistent.notification_decisions[0].reason, 'delivery-unconfirmed', 'receipt cannot precede the recorded attempt');
  assert.equal(notificationDecision(undefined, observe(), ms).should_notify, true, 'merely proposing a notification cannot create a delivery marker');
});

test('midnight carry retains delivery history and original timestamps but rejects expired evidence', () => {
  const prior = incident({ observed_at: '2026-09-11T14:30:00Z', notified_at: '2026-09-11T14:31:00Z', source_comment_id: 1 });
  const expired = make({ status: 'unresolved', observed_at: '2026-09-11T14:30:00Z', valid_until: '2026-09-11T14:50:00Z', source_comment_id: 1 });
  const midnight = '2026-09-11T15:10:00Z'; // 00:10 JST on September 12.
  const result = compact({ body: body([expired], { day: '2026-09-12', notifications: [prior] }), day: '2026-09-12', now: midnight, total: 0, observations: [observe({ observed_at: midnight })] });
  assert.equal(result.entries, 0);
  assert.deepEqual(JSON.parse(result.body).notifications, [prior]);
  assert.equal(result.notification_decisions[0].reason, 'already-notified');
});

test('equal-time conflicting notification states cannot suppress a current open incident', () => {
  const first = incident({ notified_at: '2026-09-11T03:01:00Z' });
  const result = run([noticeComment(1, [first]), noticeComment(2, [incident({ state: 'resolved' })])], { observations: [observe()] });
  assert.equal(JSON.parse(result.body).notifications[0].state, 'disputed');
  assert.equal(JSON.parse(result.body).notifications[0].notified_at, undefined);
  assert.equal(result.notification_decisions[0].should_notify, true);
  assert.equal(result.notification_decisions[0].reason, 'disputed-history');
  const attempt = incident({ attempted_at: '2026-09-11T03:01:00Z' });
  for (const records of [[attempt, incident({ state: 'resolved' })], [incident({ state: 'resolved' }), attempt]]) {
    const uncertain = run(records.map((n, i) => noticeComment(i + 1, [n])), { observations: [observe()] });
    assert.equal(uncertain.notification_decisions[0].should_notify, false, 'conflicting state observations cannot undo an actual uncertain send');
    assert.equal(uncertain.notification_decisions[0].reason, 'delivery-unconfirmed');
    assert.equal(JSON.parse(uncertain.body).notifications[0].notified_at, undefined);
  }
});

test('notification records share the existing body/comment/count ceilings and reject forged-shaped markers', () => {
  const receipts = Array.from({ length: 10 }, (_, i) => incident({ key: `fixture:${i}`, notified_at: '2026-09-11T03:01:00Z' }));
  const comments = Array.from({ length: 5 }, (_, i) => noticeComment(i + 1, receipts.slice(i * 2, i * 2 + 2), [make({ key: `${sid.slice(0, -1)}${i}|classification|-` })]));
  const result = run(comments);
  const saved = JSON.parse(result.body);
  assert.equal(saved.incident_history.length, 10);
  assert.equal(saved.notifications, undefined);
  assert.ok(saved.entries.length <= 6);
  assert.ok(Buffer.byteLength(result.body, 'utf8') <= 3072);
  assert.deepEqual(new Set(saved.incident_history.map((t) => decodeIncident(t, ms).key)), new Set(receipts.map((n) => n.key)));
  assert.throws(() => run([], { body: body([], { notifications: receipts.slice(0, 7) }) }), /Invalid compact notifications/);
  const tooMany = run([noticeComment(1, receipts.slice(0, 7))]);
  assert.equal(JSON.parse(tooMany.body).notifications, undefined);
  for (const bad of [
    { condition: 'counter-1' }, { key: 'ambiguous' }, { observed_at: '2026-02-31T03:00:00Z' },
    { notified_at: '2026-09-11T03:11:00Z' }, { state: 'resolved', notified_at: '2026-09-11T03:01:00Z' },
    { attempted_at: '2026-09-11T03:02:00Z', notified_at: '2026-09-11T03:01:00Z' }, { extra: 'x'.repeat(384) },
  ]) assert.equal(validateNotification(incident(bad), ms), null, JSON.stringify(bad));
  assert.equal(validateNotification(incident({ notified_at: '2026-09-11T02:59:00Z' }), ms, true), null, 'new comment cannot attach an earlier episode receipt');
  const active = [incident({ attempted_at: '2026-09-11T03:01:00Z' }), incident({ key: 'fixture:ack', notified_at: '2026-09-11T03:01:00Z' })];
  const resolved = Array.from({ length: 6 }, (_, i) => incident({ key: `resolved:${i}`, state: 'resolved', observed_at: '2026-09-11T03:05:00Z' }));
  const prioritized = run([noticeComment(1, active), noticeComment(2, resolved.slice(0, 3)), noticeComment(3, resolved.slice(3))]);
  assert.deepEqual(JSON.parse(prioritized.body).incident_history.slice(0, 2).map((t) => decodeIncident(t, ms).key), active.map((n) => n.key), 'new resolutions cannot evict active delivery guards');
});

test('legacy v2 without notification extension still compacts and stays idle without migration', () => {
  const empty = run([]);
  assert.equal(empty.changed, false);
  const ordinary = run([comment(1, [make()])]);
  assert.equal(JSON.parse(ordinary.body).notifications, undefined);
  assert.equal(ordinary.notification_decisions, undefined);
  const idle = compact({ body: ordinary.body, day: '2026-09-11', now, total: 1 });
  assert.equal(idle.changed, false);
});

test('compact history preserves uncertain receipts and verified resolution/recurrence', () => {
  const receipts = Array.from({ length: 7 }, (_, i) => incident({ key: `fixture:${i}`, source_comment_id: String(i + 1), attempted_at: '2026-09-11T03:01:00Z' }));
  const b = body([], { incident_history: receipts.map(encodeIncident), compacted_count: 1, last_comment_id: 1 });
  const current = observe({ key: 'fixture:0' });
  const idle = run([], { body: b, total: 1, observations: [current] });
  assert.equal(idle.notification_decisions[0].reason, 'delivery-unconfirmed');
  const resolved = { ...receipts[0], state: 'resolved', observed_at: '2026-09-11T03:05:00Z' };
  delete resolved.attempted_at; delete resolved.source_comment_id;
  const fixed = run([{ id: 1, body: 'anchor' }, noticeComment(2, [resolved])], { body: b, total: 2, observations: [current] });
  assert.equal(fixed.notification_decisions[0].reason, 'recurred');
  const stored = JSON.parse(fixed.body).incident_history.map((t) => decodeIncident(t, ms));
  assert.equal(stored.find((n) => n.key === current.key).state, 'resolved');
  assert.equal(stored.find((n) => n.key === current.key).attempted_at, undefined);
});

test('twelve maximal retained incidents fit; a thirteenth unresolved incident cannot silently evict one', () => {
  const incidents = Array.from({ length: 12 }, (_, i) => incident({ key: `${'x'.repeat(31)}:${String(i).padStart(64, '0')}`,
    observed_at: '2026-09-11T03:00:00.123Z', attempted_at: '2026-09-11T03:01:00.123Z',
    notified_at: '2026-09-11T03:02:00.123Z', source_comment_id: '12345678901234567890' }));
  const b = body([], { incident_history: incidents.map(encodeIncident) });
  const fit = run([], { body: b });
  assert.ok(fit.bytes <= 3072);
  assert.equal(fit.changed, false);
  const before = JSON.stringify(b);
  assert.throws(() => run([noticeComment(1, [incident({ key: 'fixture:13' })])], { body: b }), /Incident capacity exceeded/);
  assert.equal(JSON.stringify(b), before, 'no cursor advance or receipt mutation on failure');
  const oneResolved = incidents.map((n, i) => i ? n : { key: n.key, condition: n.condition, state: 'resolved', observed_at: n.observed_at, source_comment_id: n.source_comment_id });
  const recovered = run([noticeComment(1, [incident({ key: 'fixture:13' })])], { body: body([], { incident_history: oneResolved.map(encodeIncident) }) });
  const kept = JSON.parse(recovered.body).incident_history.map((t) => decodeIncident(t, ms));
  assert.equal(kept.length, 12);
  assert.ok(kept.some((n) => n.key === 'fixture:13'));
  assert.ok(kept.every((n) => n.state === 'open'));
});

test('outgoing incidents reserve retained capacity before authorizing a post or notification', () => {
  const incidents = Array.from({ length: 12 }, (_, i) => incident({ key: `fixture:${i}`, source_comment_id: i + 1 }));
  const b = body([], { incident_history: incidents.map(encodeIncident) });
  const observation = observe({ key: 'fixture:thirteenth' });
  const args = { body: b, observations: [observation], proposed_comment: { run_id: 'capacity', entries: [] } };
  const blocked = run([], args);
  assert.equal(blocked.should_post, false);
  assert.equal(blocked.comment_body, null);
  assert.equal(blocked.incident_posting_decisions[0].reason, 'incident-capacity');
  assert.equal(blocked.notification_decisions[0].should_notify, false, 'do not send an alert whose receipt cannot be retained');
  const withoutDraft = run([], { body: b, observations: [observation] });
  assert.equal(withoutDraft.notification_decisions[0].reason, 'incident-capacity');
  const resolved = observe({ key: 'fixture:0', state: 'resolved' });
  const replacement = run([], { ...args, observations: [observation, resolved] });
  assert.equal(replacement.should_post, true);
  const data = JSON.parse(replacement.comment_body);
  assert.equal(data.notifications.length, 2);
  const consumed = run([{ id: 20, body: replacement.comment_body }], { body: b });
  assert.equal(JSON.parse(consumed.body).incident_history.filter((t) => t[2] !== 'r').length, 12);
  const lastSlot = run([], { body: body([], { incident_history: incidents.slice(0, 11).map(encodeIncident) }),
    observations: [observation, observe({ key: 'fixture:fourteenth' })], proposed_comment: { run_id: 'two-candidates', entries: [] } });
  assert.equal(JSON.parse(lastSlot.comment_body).notifications.length, 1);
  assert.equal(lastSlot.incident_posting_decisions[1].reason, 'incident-capacity');
});

test('corrupt compact history fails instead of authorizing a new notification', () => {
  const good = encodeIncident(incident({ source_comment_id: 1 }));
  for (const bad of [[...good, 0], [...good.slice(0, 3), 'yesterday', ...good.slice(4)], [good[0], 'A'.repeat(42) + 'B', ...good.slice(2)]]) {
    assert.throws(() => run([], { body: body([], { incident_history: [bad] }) }), /Invalid compact incident history/);
  }
  assert.throws(() => run([], { body: body([], { incident_history: [good, good] }) }), /Invalid compact incident history/);
});

test('capacity can recover through an acknowledged typed resolution without skipping the unread tail', () => {
  const ids = Array.from({ length: 12 }, (_, i) => `${sid.slice(0, -2)}${String(i).padStart(2, '0')}`);
  const incidents = ids.map((stream_id, i) => incident({ key: `review-incomplete:${stream_id}`, source_comment_id: 100 + i }));
  const b = body([], { incident_history: incidents.map(encodeIncident) });
  const pending = noticeComment(1, [incident({ key: 'fixture:thirteenth' })]);
  assert.throws(() => run([pending], { body: b }), /Incident capacity exceeded/);
  const observations = ids.slice(0, 2).map((stream_id) => ({ key: `review-incomplete:${stream_id}`, state: 'resolved', observed_at: now,
    facts: { stream_id, host_revision: revision({ title: 'fixture' }), blockers: [], in_scope: false, review_complete: false } }));
  const draftInput = { body: b, day: '2026-09-11', now, total: 1, page: 1, comments: [pending], run_id: 'capacity-recovery', observations };
  const before = JSON.stringify(b);
  const draft = resolutionComment(draftInput);
  assert.equal(JSON.stringify(b), before, 'a proposed resolution never mutates history');
  assert.equal(draft.should_post, true);
  const data = JSON.parse(draft.comment_body);
  assert.deepEqual(data.entries, []);
  assert.ok(data.notifications.every((n) => n.state === 'resolved' && !n.source_comment_id && !n.notified_at));
  const receipt = { id: 2, body: draft.comment_body };
  const recovered = run([pending], { body: b, observations, resolution_receipt: receipt });
  assert.equal(recovered.compacted_count, 1);
  assert.equal(recovered.last_comment_id, 1, 'receipt does not advance past the read page');
  assert.equal(recovered.pending, true, 'new receipt comment remains unread at the cursor');
  const next = JSON.parse(recovered.body);
  const history = [...next.incident_history, ...next.resolution_guards].map((t) => decodeIncident(t, ms));
  assert.equal(history.filter((n) => n.state === 'open').length, 11);
  assert.ok(history.some((n) => n.state === 'resolved' && n.source_comment_id === 2));
  const consumed = run([pending, receipt], { body: next, total: 2 });
  assert.equal(consumed.compacted_count, 2);
  assert.equal(consumed.pending, false);
  assert.equal(JSON.parse(consumed.body).incident_history.filter((t) => t[2] === 'o').length, 11);
  for (const invalid of [
    { ...observations[0], state: 'open' },
    { ...observations[0], observed_at: '2026-09-11T03:00:00Z' },
    { ...observations[0], facts: undefined, condition: incidents[0].condition },
    { ...observations[0], facts: { ...observations[0].facts, in_scope: true } },
  ]) assert.throws(() => resolutionComment({ ...draftInput, observations: [invalid] }), /Recovery requires/);
  for (const bad of [
    { ...receipt, id: null },
    { ...receipt, body: JSON.stringify({ ...data, entries: [make()] }) },
    { ...receipt, body: JSON.stringify({ ...data, notifications: [{ ...data.notifications[0], state: 'open' }] }) },
    { ...receipt, body: JSON.stringify({ ...data, notifications: [{ ...data.notifications[0], condition: '0'.repeat(64) }] }) },
  ]) assert.throws(() => run([pending], { body: b, observations, resolution_receipt: bad }), /resolution receipt|Resolution receipt/);
});

test('one forward resolution survives intervening pages and an older late delivery receipt', () => {
  const facts = { platform: 'twitch', id: sid, platform_video_id: '2870300561', status: 'live', expires_at: '2026-09-11T02:00:00Z' };
  const a = incident({ key: `twitch-expired-live:${sid}`, condition: revision(facts), source_comment_id: 1 });
  const incidents = [a, ...Array.from({ length: 11 }, (_, i) => incident({ key: `fixture:${i}`, source_comment_id: i + 2 }))];
  const b = body([], { incident_history: incidents.map(encodeIncident), compacted_count: 20, last_comment_id: 20 });
  const firstPage = [noticeComment(21, [incident({ key: 'fixture:thirteenth' })]), ...[22, 23, 24, 25].map((id) => comment(id, []))];
  const args = { body: b, page: 5, total: 30, anchor: { position: 20, id: 20 } };
  assert.throws(() => run(firstPage, args), /Incident capacity exceeded/);
  const observation = { key: a.key, state: 'resolved', observed_at: now, facts: { ...facts, status: 'ended' } };
  const draft = resolutionComment({ ...args, comments: firstPage, day: b.day, now, run_id: 'one-real-resolution', observations: [observation] });
  const receipt = { id: 31, body: draft.comment_body };
  const recovered = run(firstPage, { ...args, observations: [observation], resolution_receipt: receipt });
  const saved = JSON.parse(recovered.body);
  assert.equal(saved.compacted_count, 25);
  assert.equal(saved.incident_history.length, 12);
  assert.deepEqual(saved.resolution_guards.map((t) => decodeIncident(t, ms).key), [a.key]);
  assert.ok(recovered.bytes <= 3072);
  // Even a stale issue count cannot make an unconsumed guard disappear.
  assert.equal(compact({ body: saved, day: b.day, now, total: 25 }).pending, true);
  const late = { ...a, notified_at: '2026-09-11T03:02:00Z' }; delete late.source_comment_id;
  const intervening = [noticeComment(26, [late]), ...[27, 28, 29, 30].map((id) => comment(id, []))];
  const middle = run(intervening, { body: saved, total: 31, page: 6, anchor: { position: 25, id: 25 } });
  const middleBody = JSON.parse(middle.body);
  assert.equal(middleBody.compacted_count, 30);
  assert.equal(middleBody.incident_history.length, 12);
  assert.equal(middleBody.resolution_guards.length, 1, 'older receipt cannot resurrect A or prune its ordering guard');
  assert.equal(middle.pending, true);
  const consumed = run([receipt], { body: middleBody, total: 31, page: 7, anchor: { position: 30, id: 30 } });
  const finalBody = JSON.parse(consumed.body);
  assert.equal(consumed.pending, false);
  assert.equal(finalBody.compacted_count, 31);
  assert.equal(finalBody.resolution_guards, undefined, 'guard retires only when its chronological source is consumed');
  assert.equal(finalBody.incident_history.length, 12);
  assert.ok(finalBody.incident_history.every((t) => t[0] !== a.key));
});

test('a resolution rejected by pending history cannot lend capacity to a new alert', () => {
  const a = incident({ key: `review-incomplete:${sid}`, source_comment_id: 1 });
  const incidents = [a, ...Array.from({ length: 11 }, (_, i) => incident({ key: `fixture:${i}`, source_comment_id: i + 2 }))];
  const b = body([], { incident_history: incidents.map(encodeIncident) });
  const resolution = { key: a.key, state: 'resolved', observed_at: now,
    facts: { stream_id: sid, host_revision: revision({ fixture: true }), blockers: [], in_scope: false, review_complete: false } };
  const open = observe({ key: 'connection:new' });
  const page = [1, 2, 3, 4, 5].map((id) => comment(id, []));
  for (const draft of [undefined, { run_id: 'backlog', entries: [] }, { run_id: 'backlog-receipt', entries: [], notifications: [{ ...open, notified_at: now }] }]) {
    const extra = draft ? { proposed_comment: draft } : {};
    for (const observations of [[open], [resolution, open]]) {
      const result = run(page, { body: b, total: 6, observations, ...extra });
      const decision = result.notification_decisions.find((n) => n.key === open.key);
      assert.equal(result.pending, true);
      assert.equal(decision.should_notify, false);
      assert.equal(decision.reason, 'incident-capacity');
      if (draft) assert.equal(result.should_post, false);
    }
  }
  const noDraft = run([], { body: b, observations: [resolution, open] });
  assert.equal(noDraft.notification_decisions.find((n) => n.key === open.key).should_notify, false, 'unposted standalone observations cannot free space either');
  const admitted = run([], { body: b, observations: [resolution, open], proposed_comment: { run_id: 'complete-history', entries: [] } });
  assert.equal(admitted.notification_decisions.find((n) => n.key === open.key).should_notify, true);
  assert.equal(JSON.parse(admitted.comment_body).notifications.length, 2, 'actual same-comment resolution can free capacity');
});

test('newer acknowledged guards override identical older resolutions and admit only later recurrences', () => {
  const ids = Array.from({ length: 12 }, (_, i) => `${sid.slice(0, -2)}${String(i).padStart(2, '0')}`);
  const facts = (i, status) => ({ platform: 'twitch', id: ids[i], platform_video_id: String(2870300561 + i), status, expires_at: '2026-09-11T02:00:00Z' });
  const incidents = ids.map((id, i) => incident({ key: `twitch-expired-live:${id}`, condition: revision(facts(i, 'live')), source_comment_id: i + 1 }));
  const b = body([], { incident_history: incidents.map(encodeIncident), compacted_count: 20, last_comment_id: 20 });
  const observations = [0, 1, 2].map((i) => ({ key: incidents[i].key, state: 'resolved', observed_at: now, facts: facts(i, 'ended') }));
  const earlier = run([], { body: body([], { incident_history: incidents.map(encodeIncident) }),
    observations: [{ ...observations[0], observed_at: '2026-09-11T03:05:00Z' }], proposed_comment: { run_id: 'earlier-resolution', entries: [] } });
  const page = [{ id: 21, body: earlier.comment_body }, noticeComment(22, [incident({ key: 'fixture:new-one' })]),
    noticeComment(23, [incident({ key: 'fixture:new-two' })]), comment(24, []), comment(25, [])];
  const args = { body: b, day: b.day, now, page: 5, total: 30, comments: page, anchor: { position: 20, id: 20 }, observations };
  assert.throws(() => compact(args), /Incident capacity exceeded/);
  const draft = resolutionComment({ ...args, run_id: 'new-ordering-boundary' });
  assert.equal(JSON.parse(draft.comment_body).notifications.length, 3);
  const receipt = { id: 31, body: draft.comment_body };
  const recovered = compact({ ...args, resolution_receipt: receipt });
  const saved = JSON.parse(recovered.body);
  assert.equal(saved.resolution_guards.length, 3);
  assert.equal(saved.incident_history.filter((t) => t[2] === 'o').length, 11);
  assert.ok(!saved.incident_history.some((t) => t[0] === incidents[0].key), 'initial fold replaces the older identical resolution');
  // Also exercise loading a body that still caches the superseded ordinary
  // resolution, as the previous implementation emitted during recovery.
  const older = { ...JSON.parse(earlier.comment_body).notifications[0], source_comment_id: 21 };
  const cached = { ...saved, incident_history: [...saved.incident_history, encodeIncident(older)] };
  const recurrence = { ...incidents[0], observed_at: '2026-09-11T03:07:00Z' }; delete recurrence.source_comment_id;
  const middlePage = [noticeComment(26, [recurrence]), noticeComment(27, [incident({ key: 'fixture:new-three' })]), ...[28, 29, 30].map((id) => comment(id, []))];
  const middle = run(middlePage, { body: cached, total: 31, page: 6, anchor: { position: 25, id: 25 } });
  const middleBody = JSON.parse(middle.body);
  assert.equal(middleBody.compacted_count, 30);
  assert.equal(middleBody.incident_history.filter((t) => t[2] === 'o').length, 12);
  assert.ok(!middleBody.incident_history.some((t) => t[0] === incidents[0].key), '03:10 guard supersedes the 03:07 recurrence after loading');
  const consumed = run([receipt], { body: middleBody, total: 31, page: 7, anchor: { position: 30, id: 30 } });
  assert.equal(consumed.pending, false);
  assert.equal(JSON.parse(consumed.body).resolution_guards, undefined);
  const withRoom = { ...cached, incident_history: cached.incident_history.filter((t) => t[0] !== incidents[3].key) };
  const genuine = run([noticeComment(26, [{ ...recurrence, observed_at: '2026-09-11T03:11:00Z' }]), ...middlePage.slice(1)],
    { body: withRoom, now: '2026-09-11T03:12:00Z', total: 31, page: 6, anchor: { position: 25, id: 25 } });
  const current = JSON.parse(genuine.body).incident_history.map((t) => decodeIncident(t, ms + 120000)).find((n) => n.key === recurrence.key);
  assert.equal(current.state, 'open', 'a genuinely newer recurrence remains actionable');
  assert.equal(Date.parse(current.observed_at), Date.parse('2026-09-11T03:11:00Z'));
});

test('recovery preflight includes the validated overflow page before spending the sole comment', () => {
  const uid = (i) => `12345678-1234-4234-8234-${String(i).padStart(12, '0')}`;
  const record = (i, state) => incident({ key: `twitch-expired-live:${uid(i)}`, state, source_comment_id: 1000000000 + i,
    observed_at: '2026-09-11T03:00:00.123Z', ...(state === 'open' ? { attempted_at: '2026-09-11T03:01:00.123Z', notified_at: '2026-09-11T03:02:00.123Z' } : {}) });
  const incidents = Array.from({ length: 12 }, (_, i) => record(i, 'open'));
  const guards = Array.from({ length: 5 }, (_, i) => ({ ...record(i + 20, 'resolved'), source_comment_id: 1000000040 + i }));
  const b = body([], { compacted_count: 20, last_comment_id: 1000000020, incident_history: incidents.map(encodeIncident), resolution_guards: guards.map(encodeIncident) });
  assert.ok(Buffer.byteLength(JSON.stringify(b)) < 3072);
  const incoming = record(50, 'open'); delete incoming.source_comment_id;
  const page = [noticeComment(1000000021, [incoming]), ...[22, 23, 24, 25].map((i) => comment(1000000000 + i, []))];
  const observation = { key: incidents[0].key, state: 'resolved', observed_at: now,
    facts: { platform: 'twitch', id: uid(0), platform_video_id: '2870300561', status: 'ended', expires_at: '2026-09-11T02:00:00Z' } };
  const args = { body: b, day: b.day, now, total: 30, page: 5, comments: page, anchor: { position: 20, id: 1000000020 }, observations: [observation] };
  const before = JSON.stringify(args);
  assert.throws(() => compact(args), /Incident capacity exceeded/);
  assert.throws(() => resolutionComment({ ...args, run_id: 'known-byte-shortfall' }), /Incident capacity exceeded/);
  assert.equal(JSON.stringify(args), before, 'no body/cursor mutation before posting');
  assert.throws(() => resolutionComment({ ...args, total: undefined, run_id: 'missing-read-input' }), /cursor/);
  assert.throws(() => resolutionComment({ ...args, comments: page.slice(1), run_id: 'truncated-read-input' }), /Truncated/);
  assert.throws(() => resolutionComment({ ...args, anchor: { position: 20, id: 999 }, run_id: 'wrong-anchor' }), /anchor/);
  const room = { ...args, body: { ...b, resolution_guards: b.resolution_guards.slice(1) } };
  const draft = resolutionComment({ ...room, run_id: 'bounded-recovery' });
  assert.equal(draft.should_post, true);
  const folded = compact({ ...room, resolution_receipt: { id: 1000000031, body: draft.comment_body } });
  assert.ok(folded.bytes <= 3072);
  assert.equal(folded.compacted_count, 25);
  assert.equal(JSON.parse(folded.body).incident_history.filter((t) => t[2] === 'o').length, 12);
});

test('forward guards are bounded, validated, and reserved before publishing a recovery', () => {
  const guards = Array.from({ length: 6 }, (_, i) => encodeIncident(incident({ key: `fixture:resolved-${String(i).padStart(20, '0')}`, state: 'resolved', source_comment_id: i + 100 })));
  const a = incident({ key: `review-incomplete:${sid}`, source_comment_id: 1 });
  const b = body([], { incident_history: [encodeIncident(a)], resolution_guards: guards });
  const observation = { key: a.key, state: 'resolved', observed_at: now,
    facts: { stream_id: sid, host_revision: revision({ fixture: true }), blockers: [], in_scope: false, review_complete: false } };
  assert.throws(() => resolutionComment({ body: b, day: b.day, now, total: 0, run_id: 'seventh-guard', observations: [observation] }), /Incident capacity exceeded/);
  for (const invalid of [[...guards, guards[0]], [guards[0], guards[0]], [encodeIncident(a)], [guards[0].slice(1)]]) {
    assert.throws(() => run([], { body: body([], { resolution_guards: invalid }) }), /Invalid resolution guards/);
  }
  const crowded = body([], { incident_history: Array.from({ length: 11 }, (_, i) => encodeIncident(incident({
    key: `fixture:${String(i).padStart(60, '0')}`, source_comment_id: '12345678901234567890' }))), resolution_guards: guards });
  // Choose a valid under-budget fixture with room for eleven ordinary subjects;
  // adding a maximum-size twelfth must be denied if its guard bytes do not fit.
  assert.ok(Buffer.byteLength(JSON.stringify(crowded)) <= 3072);
  const result = run([], { body: crowded, observations: [observe({ key: `${'x'.repeat(31)}:${'1'.repeat(64)}` })] });
  assert.equal(result.notification_decisions[0].should_notify, false);
  assert.equal(result.notification_decisions[0].reason, 'incident-capacity');
});

test('identity-free review handoff survives expired evidence and closes only on current completion/scope facts', () => {
  const key = `review-incomplete:${sid}`;
  const facts = { stream_id: sid, host_revision: revision({ title: 'fixture' }), blockers: ['frame:bot_wall'], in_scope: true, review_complete: false };
  const observation = { key, state: 'open', observed_at: now, facts };
  const entry = make({ key: `${sid}|review|-`, status: 'unresolved', incident_key: key,
    value: { owner: 'cursor-scheduled', blockers: facts.blockers, run_id: 'fixture-only' }, valid_until: '2026-09-11T03:20:00Z' });
  const first = run([], { observations: [observation], proposed_comment: { run_id: 'first', entries: [entry] } });
  assert.equal(first.should_post, true);
  assert.equal(first.notification_decisions[0].should_notify, false, 'handoff is not another human alert');
  const at = '2026-09-11T04:10:00Z';
  const next = run([{ id: 1, body: first.comment_body }], { now: at, observations: [{ ...observation, observed_at: at }], proposed_comment: { run_id: 'next', entries: [] } });
  assert.equal(next.entries, 0);
  assert.equal(next.should_post, false);
  assert.equal(JSON.parse(next.body).notifications[0].state, 'open');
  for (const completedFacts of [{ ...facts, blockers: [], review_complete: true }, { ...facts, in_scope: false }]) {
    const closed = compact({ body: next.body, day: '2026-09-11', total: 1, now: at,
      observations: [{ key, state: 'resolved', observed_at: at, facts: completedFacts }], proposed_comment: { run_id: 'closed', entries: [] } });
    assert.equal(JSON.parse(closed.comment_body).notifications[0].state, 'resolved');
  }
  const invalid = run([], { observations: [{ ...observation, state: 'resolved' }], proposed_comment: { run_id: 'invalid', entries: [entry] } });
  assert.equal(invalid.should_post, false);
  const unbound = run([], { observations: [observation], proposed_comment: { run_id: 'unbound', entries: [{ ...entry, incident_key: undefined }] } });
  assert.equal(unbound.should_post, false);
  assert.equal(unbound.comment_body, null, 'a rejected initial handoff cannot create an already-reported marker');
});

test('review handoffs reject generic/wrong-stream bindings and permit a corrected initial submission', () => {
  const key = `review-incomplete:${sid}`;
  const facts = { stream_id: sid, host_revision: revision({ host: 'fixture' }), blockers: ['frame:bot_wall'], in_scope: true, review_complete: false };
  const observation = { key, state: 'open', observed_at: now, facts };
  const entry = make({ key: `${sid}|review|-`, status: 'unresolved', incident_key: key,
    value: { owner: 'cursor-scheduled', blockers: facts.blockers, run_id: 'fixture' }, valid_until: '2026-09-11T03:20:00Z' });
  const generic = observe({ key: 'db-write-unavailable:fixture_project' });
  const bypass = run([], { observations: [generic], proposed_comment: { run_id: 'generic', entries: [{ ...entry, incident_key: generic.key }] } });
  assert.deepEqual(JSON.parse(bypass.comment_body).entries, []);
  assert.equal(bypass.posting_decisions[0].reason, 'missing-or-invalid-incident-binding');
  for (const bad of [
    { ...entry, incident_key: undefined },
    { ...entry, key: `${person}|review|-` },
    { ...entry, value: { ...entry.value, owner: 'someone-else' } },
    { ...entry, value: { ...entry.value, blockers: ['identity:unknown'] } },
    { ...entry, value: { ...entry.value, run_id: '' } },
    { ...entry, status: 'verified' },
  ]) {
    const rejected = run([], { observations: [observation], proposed_comment: { run_id: 'rejected', entries: [bad] } });
    assert.equal(rejected.should_post, false);
    assert.equal(rejected.comment_body, null);
    assert.equal(rejected.incident_posting_decisions[0].reason, 'missing-review-handoff');
  }
  const corrected = run([], { now: '2026-09-11T03:11:00Z', observations: [{ ...observation, observed_at: '2026-09-11T03:11:00Z' }],
    proposed_comment: { run_id: 'corrected', entries: [{ ...entry, observed_at: '2026-09-11T03:11:00Z' }] } });
  assert.equal(corrected.should_post, true);
  const posted = JSON.parse(corrected.comment_body);
  assert.equal(posted.entries.length, 1);
  assert.equal(posted.notifications[0].key, key);
  const closure = { ...observation, state: 'resolved', observed_at: '2026-09-11T03:12:00Z', facts: { ...facts, blockers: [], review_complete: true } };
  const resolved = run([{ id: 1, body: corrected.comment_body }], { now: closure.observed_at, observations: [closure], proposed_comment: { run_id: 'resolved', entries: [] } });
  assert.equal(JSON.parse(resolved.comment_body).notifications[0].state, 'resolved', 'state-only verified resolution remains valid');
});

test('notification decisions require fresh bounded observations; incomplete history cannot suppress current alerts', () => {
  assert.throws(() => notificationDecision(undefined, incident(), ms), /stale current/);
  assert.throws(() => notificationDecision(undefined, observe({ notified_at: now }), ms), /current notification/);
  assert.throws(() => run([], { observations: Array.from({ length: 7 }, (_, i) => observe({ key: `fixture:${i}` })) }), /unbounded current/);
  assert.throws(() => run([], { observations: [observe(), observe()] }), /unbounded current/);
  const comments = Array.from({ length: 5 }, (_, i) => ({ id: i + 1, body: 'setup' }));
  const partial = run(comments, { total: 6, observations: [observe()] });
  assert.equal(partial.pending, true);
  assert.equal(partial.notification_decisions[0].should_notify, true);
  assert.equal(partial.notification_decisions[0].record_needed, true);
  assert.equal(partial.notification_decisions[0].reason, 'history-incomplete');
  const untrustedReceipt = run(comments, { total: 6, body: body([], { notifications: [incident({ notified_at: '2026-09-11T03:01:00Z', source_comment_id: 1 })] }), observations: [observe()] });
  assert.equal(untrustedReceipt.notification_decisions[0].should_notify, true, 'unread tail may contain resolution and recurrence after the known receipt');
  const pendingAttempt = run(comments, { total: 6, body: body([], { notifications: [incident({ attempted_at: '2026-09-11T03:01:00Z', source_comment_id: 1 })] }), observations: [observe(), observe({ key: 'fixture:new' })] });
  assert.equal(pendingAttempt.notification_decisions[0].should_notify, false, 'backlog must not turn an uncertain delivery into an automatic retry');
  assert.equal(pendingAttempt.notification_decisions[0].reason, 'delivery-unconfirmed');
  assert.equal(pendingAttempt.notification_decisions[1].should_notify, true);
  assert.equal(pendingAttempt.notification_decisions[1].reason, 'history-incomplete');
  assert.equal(notificationDecision(incident({ observed_at: now, notified_at: now }), observe({ observed_at: '2026-09-11T03:09:00Z' }), ms).reason, 'newer-history-recheck');
});

// Exact incident identity, old condition hash and uncertain receipt from the
// repeated Tsurugi posts on #1052; no production service is contacted.
const tsurugiNow = '2026-09-12T09:43:33Z';
const tsurugiFacts = { platform: 'twitch', id: '64f9e651-10eb-4e50-86ed-bd2e83e4dda4', platform_video_id: '2870300561', status: 'live', expires_at: '2026-09-11T23:27:19Z' };
const tsurugiReceipt = { key: `twitch-expired-live:${tsurugiFacts.id}`, condition: '9de8ffb4a0e0b6c2fafcb18856d90fae51dc6717783bc94a8247f57c645ececf', state: 'open', observed_at: '2026-09-12T07:36:30Z', attempted_at: '2026-09-12T07:36:30Z', source_comment_id: 5644532139 };
const tsurugiEntry = {
  key: 'ef0ebb27-17fb-4e7f-b4ea-ecd3aafd7c23|worker|a8dacb9c-1af8-4603-8ed0-f480ea56b8d6', revision: '078ff5f01e13990c16088380603b0bbe7699f9d692d0ffad04b196c09f4e82da', status: 'unresolved', observed_at: '2026-09-12T09:40:00Z', valid_until: '2026-09-12T10:00:00Z',
  value: { expires_at: '2026-09-11T23:27:19Z', gql: null, row: tsurugiFacts.id, status: 'live', vid: '2870300561' }, evidence: 'Tsurugi GQL null; DB twitch live expired — worker.', incident_key: tsurugiReceipt.key,
};
const tsurugiCurrent = { key: tsurugiReceipt.key, state: 'open', observed_at: tsurugiEntry.observed_at, facts: tsurugiFacts };
const tsurugiBody = (more = {}) => body([], { day: '2026-09-12', compacted_count: 19, last_comment_id: 5645095345, notifications: [tsurugiReceipt], ...more });
const tsurugiDraft = (more = {}) => ({ run_id: 'grok-bot:tsukimi-next-full-sweep:2026-09-12T09:43:33Z', entries: [tsurugiEntry], ...more });
const replay = (more = {}) => compact({ day: '2026-09-12', now: tsurugiNow, total: 19, body: tsurugiBody(), observations: [tsurugiCurrent], proposed_comment: tsurugiDraft(), ...more });
const novelEntry = () => make({ observed_at: tsurugiEntry.observed_at, valid_until: '2026-09-12T10:40:00Z' });

test('actual Tsurugi replay cannot post unchanged debt after evidence expires or revisions change', () => {
  assert.equal(revision(tsurugiFacts), tsurugiReceipt.condition);
  const expired = { ...tsurugiEntry, observed_at: tsurugiReceipt.observed_at, valid_until: '2026-09-12T07:56:30Z', source_comment_id: tsurugiReceipt.source_comment_id };
  delete expired.incident_key;
  for (const draft of [tsurugiEntry, { ...tsurugiEntry, revision: revision({ screenshot: 'new bytes' }), evidence: 'Same expired row, freshly rechecked.' }]) {
    const result = replay({ body: tsurugiBody({ entries: [expired] }), proposed_comment: tsurugiDraft({ entries: [draft] }) });
    assert.equal(result.entries, 0, 'expired evidence does not remove incident history');
    assert.equal(result.should_post, false);
    assert.equal(result.comment_body, null);
    assert.equal(result.posting_decisions[0].reason, 'already-reported');
    assert.equal(result.notification_decisions[0].reason, 'delivery-unconfirmed');
  }
});

test('Twitch fact hashes normalize timestamps and ignore an LLM-supplied condition', () => {
  for (const expires_at of ['2026-09-11T23:27:19Z', '2026-09-11T23:27:19.0Z', '2026-09-11T23:27:19.000Z']) {
    const result = replay({ observations: [{ ...tsurugiCurrent, facts: { ...tsurugiFacts, expires_at }, condition: revision({ arbitrary: expires_at }) }] });
    assert.equal(result.notification_decisions[0].condition, tsurugiReceipt.condition);
    assert.equal(result.should_post, false);
    assert.equal(result.comment_body, null);
  }
});

test('missing, stale or mismatched incident bindings omit worker claims but preserve unrelated findings', () => {
  const noBinding = { ...tsurugiEntry }; delete noBinding.incident_key;
  const cases = [
    { entry: noBinding }, { entry: { ...tsurugiEntry, incident_key: 'twitch-expired-live:other' } },
    { observations: [] }, { observations: [{ ...tsurugiCurrent, observed_at: '2026-09-12T09:00:00Z' }] },
    { observations: [{ ...tsurugiCurrent, facts: undefined, condition: tsurugiReceipt.condition }] },
    { observations: [{ ...tsurugiCurrent, facts: { ...tsurugiFacts, id: sid } }] },
    { observations: [{ ...tsurugiCurrent, state: 'resolved' }] },
    ...[{ row: sid }, { vid: '123' }, { status: 'ended' }, { expires_at: '2026-09-12T08:00:00Z' }, { id: sid }, { platform_video_id: '123' }].map((value) => ({ entry: { ...tsurugiEntry, value: { ...tsurugiEntry.value, ...value } } })),
  ];
  for (const item of cases) {
    const result = replay({ ...(item.observations ? { observations: item.observations } : {}), proposed_comment: tsurugiDraft({ entries: [item.entry ?? tsurugiEntry, novelEntry()] }) });
    assert.equal(result.should_post, true, JSON.stringify(item));
    const output = JSON.parse(result.comment_body);
    assert.deepEqual(output.entries, [novelEntry()]);
    assert.equal(output.notifications, undefined);
    assert.equal(result.posting_decisions[0].should_post, false);
  }
});

test('every worker facet requires a fresh incident binding, including non-Twitch incidents', () => {
  const worker = { ...make(), key: `${sid}|worker|${person}`, status: 'unresolved', valid_until: '2026-09-11T03:20:00Z' };
  const missing = run([], { proposed_comment: { run_id: 'fixture', entries: [worker] } });
  assert.equal(missing.should_post, false);
  assert.equal(missing.comment_body, null);
  const current = observe({ key: `worker-check:${sid}` });
  const bound = run([], { observations: [current], proposed_comment: { run_id: 'fixture', entries: [{ ...worker, incident_key: current.key }] } });
  assert.equal(bound.should_post, true);
  assert.equal(JSON.parse(bound.comment_body).entries[0].incident_key, undefined);
});

test('a new incident generates a legacy v2 GitHub state receipt without claiming DM delivery', () => {
  const result = replay({ body: tsurugiBody({ notifications: [] }) });
  assert.equal(result.should_post, true);
  const output = JSON.parse(result.comment_body);
  assert.equal(output.protocol, PROTOCOL);
  assert.equal(output.entries.length, 1);
  assert.equal(output.entries[0].incident_key, undefined);
  assert.deepEqual(output.notifications, [{ key: tsurugiReceipt.key, condition: tsurugiReceipt.condition, state: 'open', observed_at: tsurugiCurrent.observed_at }]);
  assert.equal(JSON.parse(result.body).notifications, undefined, 'an unposted draft must not add incident history');
  const consumed = compact({ body: body([], { day: '2026-09-12' }), day: '2026-09-12', now: tsurugiNow, total: 1, page: 1, comments: [{ id: 1, body: result.comment_body }], observations: [tsurugiCurrent], proposed_comment: tsurugiDraft() });
  assert.equal(consumed.should_post, false);
  assert.equal(consumed.incident_posting_decisions[0].reason, 'already-reported');
  assert.equal(consumed.notification_decisions[0].should_notify, false, 'historical debt alone is not an actionable alert');
  assert.equal(consumed.notification_decisions[0].reason, 'historical-maintenance');
  assert.equal(JSON.parse(consumed.body).notifications[0].notified_at, undefined, 'GitHub posting does not pretend a DM was delivered');
  assert.equal(JSON.parse(consumed.body).notifications[0].source_comment_id, 1);
});

test('changed conditions, resolution and recurrence can post and become durable history', () => {
  const changedFacts = { ...tsurugiFacts, platform_video_id: '2870999999' };
  const changed = replay({ observations: [{ ...tsurugiCurrent, facts: changedFacts }], proposed_comment: tsurugiDraft({ entries: [{ ...tsurugiEntry, value: { ...tsurugiEntry.value, vid: changedFacts.platform_video_id } }] }) });
  assert.equal(changed.should_post, true);
  assert.equal(changed.incident_posting_decisions[0].reason, 'condition-changed');
  assert.equal(JSON.parse(changed.comment_body).notifications[0].condition, revision(changedFacts));
  const resolvedFacts = { ...tsurugiFacts, status: 'ended' };
  const resolved = replay({ observations: [{ ...tsurugiCurrent, state: 'resolved', facts: resolvedFacts }], proposed_comment: tsurugiDraft({ entries: [] }) });
  assert.equal(resolved.should_post, true, 'state-only resolution is retained');
  const [resolution] = JSON.parse(resolved.comment_body).notifications;
  assert.equal(resolution.state, 'resolved');
  assert.equal(resolution.notified_at, undefined);
  assert.equal(resolution.attempted_at, undefined);
  const recurred = replay({ body: tsurugiBody({ notifications: [{ ...resolution, source_comment_id: 5645095346 }] }), observations: [{ ...tsurugiCurrent, observed_at: '2026-09-12T09:42:00Z' }] });
  assert.equal(recurred.should_post, true);
  assert.equal(recurred.incident_posting_decisions[0].reason, 'recurred');
  assert.equal(recurred.notification_decisions[0].reason, 'historical-maintenance');
  assert.equal(JSON.parse(recurred.comment_body).notifications[0].attempted_at, undefined);
});

test('resolved observations without prior incident history do not create all-clear posts', () => {
  const result = replay({ body: tsurugiBody({ notifications: [] }), observations: [{ ...tsurugiCurrent, state: 'resolved', facts: { ...tsurugiFacts, status: 'ended' } }], proposed_comment: tsurugiDraft({ entries: [] }) });
  assert.equal(result.should_post, false);
  assert.equal(result.comment_body, null);
  assert.equal(result.incident_posting_decisions[0].reason, 'unrecorded-resolution');
});

test('confirmed receipt update can post alone while unchanged worker evidence is removed', () => {
  const receipt = { ...tsurugiReceipt, notified_at: '2026-09-12T07:37:00Z' }; delete receipt.source_comment_id;
  const result = replay({ proposed_comment: tsurugiDraft({ notifications: [receipt] }) });
  assert.equal(result.should_post, true);
  assert.deepEqual(JSON.parse(result.comment_body), { protocol: PROTOCOL, run_id: tsurugiDraft().run_id, entries: [], notifications: [receipt] });
  assert.equal(result.posting_decisions[0].should_post, false);
  assert.equal(result.posting_decisions[1].reason, 'receipt-update');
  const again = replay({ body: tsurugiBody({ notifications: [{ ...receipt, source_comment_id: 5645095346 }] }), proposed_comment: tsurugiDraft({ notifications: [receipt] }) });
  assert.equal(again.should_post, false);
  assert.equal(again.comment_body, null);
});

test('receipts need matching fresh facts, chronology and a real new delivery marker', () => {
  const valid = { ...tsurugiReceipt, notified_at: '2026-09-12T07:37:00Z' }; delete valid.source_comment_id;
  const cases = [
    { receipt: { ...valid, source_comment_id: 10 } },
    { receipt: { ...valid, condition: revision({ fake: 'condition' }) } },
    { receipt: { ...valid, notified_at: '2026-09-12T07:35:00Z' } },
    { receipt: { ...valid, observed_at: '2026-09-12T07:00:00Z' } },
    { receipt: { ...valid, observed_at: tsurugiNow, notified_at: tsurugiNow } },
    { receipt: { key: valid.key, condition: valid.condition, state: valid.state, observed_at: valid.observed_at } },
    { observations: [] }, { observations: [{ ...tsurugiCurrent, facts: { ...tsurugiFacts, id: sid } }] },
  ];
  for (const item of cases) {
    const result = replay({ ...(item.observations ? { observations: item.observations } : {}), proposed_comment: tsurugiDraft({ entries: [], notifications: [item.receipt ?? valid] }) });
    assert.equal(result.should_post, false, JSON.stringify(item));
    assert.equal(result.comment_body, null);
  }
});

test('new, changed and recurred episodes cannot inherit an older observation receipt', () => {
  const changedFacts = { ...tsurugiFacts, platform_video_id: '2870999999' };
  const cases = [
    { prior: [], current: tsurugiCurrent, condition: tsurugiReceipt.condition },
    { prior: [tsurugiReceipt], current: { ...tsurugiCurrent, facts: changedFacts }, condition: revision(changedFacts) },
    { prior: [{ ...tsurugiReceipt, state: 'resolved', attempted_at: undefined }], current: tsurugiCurrent, condition: tsurugiReceipt.condition },
  ];
  for (const item of cases) {
    const oldReceipt = { key: tsurugiReceipt.key, condition: item.condition, state: 'open', observed_at: tsurugiReceipt.observed_at, notified_at: '2026-09-12T07:37:00Z' };
    const result = replay({ body: tsurugiBody({ notifications: item.prior }), observations: [item.current], proposed_comment: tsurugiDraft({ entries: [], notifications: [oldReceipt] }) });
    assert.equal(result.should_post, true, 'the fresh incident state remains eligible');
    assert.equal(result.posting_decisions[0].should_post, false, 'old receipt must not acknowledge this episode');
    assert.equal(JSON.parse(result.comment_body).notifications[0].notified_at, undefined);
    const currentReceipt = { ...oldReceipt, observed_at: item.current.observed_at, notified_at: tsurugiNow };
    const confirmed = replay({ body: tsurugiBody({ notifications: item.prior }), observations: [item.current], proposed_comment: tsurugiDraft({ entries: [], notifications: [currentReceipt] }) });
    assert.equal(confirmed.posting_decisions[0].reason, 'receipt-update');
    assert.equal(JSON.parse(confirmed.comment_body).notifications[0].notified_at, tsurugiNow);
  }
  const loggedOnly = { ...tsurugiReceipt }; delete loggedOnly.attempted_at;
  const staleFirstReceipt = { ...loggedOnly, notified_at: '2026-09-12T07:37:00Z' }; delete staleFirstReceipt.source_comment_id;
  const result = replay({ body: tsurugiBody({ notifications: [loggedOnly] }), proposed_comment: tsurugiDraft({ notifications: [staleFirstReceipt] }) });
  assert.equal(result.should_post, false, 'GitHub provenance alone cannot bind an older DM receipt');
});

test('incomplete history suppresses incident posts and receipts while current checks and other findings survive', () => {
  const comments = Array.from({ length: 5 }, (_, i) => ({ id: i + 1, body: 'setup' }));
  const receipt = { ...tsurugiReceipt, notified_at: '2026-09-12T07:37:00Z' }; delete receipt.source_comment_id;
  const result = replay({ body: tsurugiBody({ compacted_count: 0, last_comment_id: null }), page: 1, comments, total: 6, proposed_comment: tsurugiDraft({ entries: [tsurugiEntry, novelEntry()], notifications: [receipt] }) });
  assert.equal(result.pending, true);
  assert.equal(result.incident_posting_decisions[0].reason, 'history-incomplete');
  assert.equal(result.notification_decisions[0].reason, 'delivery-unconfirmed');
  assert.deepEqual(JSON.parse(result.comment_body).entries, [novelEntry()]);
  assert.equal(JSON.parse(result.comment_body).notifications, undefined);
  const onlyIncident = replay({ body: tsurugiBody({ compacted_count: 0, last_comment_id: null }), page: 1, comments, total: 6 });
  assert.equal(onlyIncident.should_post, false);
});

test('older or equal-time contradictory current facts cannot post a state transition', () => {
  const changed = { ...tsurugiCurrent, facts: { ...tsurugiFacts, status: 'ended' }, state: 'resolved' };
  for (const observed_at of [tsurugiCurrent.observed_at, '2026-09-12T09:41:00Z']) {
    const result = replay({ body: tsurugiBody({ notifications: [{ ...tsurugiReceipt, observed_at, attempted_at: observed_at }] }), observations: [changed], proposed_comment: tsurugiDraft({ entries: [] }) });
    assert.equal(result.should_post, false);
    assert.equal(result.incident_posting_decisions[0].reason, 'newer-history-recheck');
  }
});

test('empty/duplicate ordinary drafts are no-post and malformed or oversized overall proposals fail closed', () => {
  const empty = replay({ observations: [], proposed_comment: tsurugiDraft({ entries: [] }) });
  assert.equal(empty.should_post, false);
  assert.equal(empty.comment_body, null);
  const duplicate = run([comment(1, [make()])], { proposed_comment: { run_id: 'fixture', entries: [make()] } });
  assert.equal(duplicate.should_post, false);
  assert.equal(duplicate.posting_decisions[0].reason, 'duplicate-evidence');
  for (const proposal of [null, {}, tsurugiDraft({ run_id: '' }), tsurugiDraft({ entries: Array(9).fill(tsurugiEntry) }), tsurugiDraft({ notifications: Array(7).fill(tsurugiReceipt) })]) assert.throws(() => replay({ proposed_comment: proposal }), /proposed comment/);
  assert.throws(() => replay({ proposed_comment: tsurugiDraft({ entries: [tsurugiEntry, tsurugiEntry] }) }), /Duplicate proposed entry key/);
  assert.throws(() => replay({ observations: [], proposed_comment: tsurugiDraft({ entries: Array.from({ length: 8 }, (_, i) => ({ ...novelEntry(), key: `${sid.slice(0, -1)}${i}|classification|-` })) }) }), /2048 bytes/);
  assert.throws(() => replay({ extra: 'x'.repeat(65536) }), /64 KiB/);
  const tool = fileURLToPath(new URL('./automation-daily-sync.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [tool], { input: JSON.stringify({ day: '2026-09-12', now: tsurugiNow, total: 19, body: tsurugiBody(), proposed_comment: null }), encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '', 'invalid CLI input produces no postable output');
});
