#!/usr/bin/env node
// Pure local compaction for the review bots. No network, DB, or credential access.
import { createHash } from 'node:crypto';
import { readSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const PROTOCOL = 'tsubaki-daily-sync/v2';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const KEY = new RegExp(`^(${UUID})\\|(classification|collaborator|identity|availability|worker|review)\\|(${UUID}|-)$`);
const HEX = /^[a-f0-9]{64}$/;
const STATES = new Set(['verified', 'applied', 'unresolved', 'pending_worker', 'disputed']);
const INCIDENT_KEY = /^[a-z][a-z0-9_-]{0,47}:[A-Za-z0-9_-]{1,64}$/;
const NOTIFICATION_STATES = new Set(['open', 'resolved', 'disputed']);
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const bytes = (v) => Buffer.byteLength(typeof v === 'string' ? v : JSON.stringify(v), 'utf8');
const id = (v) => (Number.isSafeInteger(v) && v > 0) || (typeof v === 'string' && /^[1-9][0-9]{0,19}$/.test(v));
const time = (v) => {
  if (typeof v !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(v)) return NaN;
  const ms = Date.parse(v);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 19) === v.slice(0, 19) ? ms : NaN;
};
const iso = (v) => new Date(v).toISOString();
const outcome = (s) => s === 'verified' || s === 'applied' ? 'resolved' : s;
const fail = (message) => { throw new Error(message); };

export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (object(value)) return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}

export function revision(basis) {
  return createHash('sha256').update(canonical(basis), 'utf8').digest('hex');
}

// Narrow model of the persisted external-chip path in collaborators/queries.ts:
// external identity approval governs eligibility and rows group by identity.
// This does not assert browser visibility or infer a participant's identity.
export function assessExternalChips(input) {
  if (!object(input) || bytes(input) > 65536 || !Array.isArray(input.checks) || input.checks.length > 64) fail('Invalid/unbounded chip checks');
  const now = time(input.now), seen = new Set();
  if (!Number.isFinite(now)) fail('Invalid now timestamp');
  return input.checks.map((c) => {
    const key = `${c?.stream_id}|collaborator|${c?.external_streamer_id}`;
    if (!object(c) || !KEY.test(key) || seen.has(key) ||
        !['approved', 'pending', 'rejected'].includes(c.identity_review_status) ||
        !Number.isSafeInteger(c.linked_row_count) || c.linked_row_count < 0 || c.linked_row_count > 1000 ||
        !['ensure_present', 'ensure_absent', 'deduplicate', 'change_row_status'].includes(c.intent) ||
        !Number.isFinite(time(c.observed_at)) || time(c.observed_at) > now || now - time(c.observed_at) > 300000) fail('Invalid/stale chip check');
    seen.add(key);
    const count = c.identity_review_status === 'approved' && c.linked_row_count > 0 ? 1 : 0;
    const result = { key, eligible_chip_count: count, actionable: false, row_status_write_effective: false };
    if (c.intent === 'deduplicate') return { ...result, reason: 'grouped-by-identity' };
    if (c.intent === 'change_row_status') return { ...result, reason: 'external-row-status-ignored' };
    if (c.intent === 'ensure_absent') return { ...result, actionable: count > 0,
      reason: count ? 'effective-link-removal-required' : 'already-filtered-or-unlinked' };
    return { ...result, actionable: !count,
      reason: count ? 'already-linked' : c.identity_review_status !== 'approved' ? 'identity-approval-required' : 'verified-link-required' };
  });
}

// Delivery history has no evidence TTL. It can suppress a duplicate message,
// never an investigation, repair, or current-state check.
export function validateNotification(n, now, fromComment = false) {
  if (!object(n) || bytes(n) > 384 || typeof n.key !== 'string' || n.key.length > 96 || !INCIDENT_KEY.test(n.key)) return null;
  if (!HEX.test(n.condition ?? '') || !NOTIFICATION_STATES.has(n.state)) return null;
  const observed = time(n.observed_at);
  if (!Number.isFinite(observed) || observed > now) return null;
  for (const field of ['notified_at', 'attempted_at']) {
    if (n[field] !== undefined && (n.state !== 'open' || !Number.isFinite(time(n[field])) || time(n[field]) > now || (fromComment && time(n[field]) < observed))) return null;
  }
  if (n.notified_at && n.attempted_at && time(n.notified_at) < time(n.attempted_at)) return null;
  if (n.source_comment_id !== undefined && !id(n.source_comment_id)) return null;
  const allowed = ['key', 'condition', 'state', 'observed_at', 'notified_at', 'attempted_at', 'source_comment_id'];
  return Object.fromEntries(allowed.filter((k) => n[k] !== undefined).map((k) => [k, n[k]]));
}

// Lossless wire encoding, not a hash-only tombstone: keep the subject, every
// timestamp and the actual comment ID so resolutions/late receipts remain
// verifiable. Old v2 comments and bodies are still readable. Only the keeper
// writes incident_history; ordinary readers may ignore this optional field.
export function encodeIncident(n) {
  return [n.key, Buffer.from(n.condition, 'hex').toString('base64url'),
    { open: 'o', resolved: 'r', disputed: 'd' }[n.state], time(n.observed_at),
    n.source_comment_id, n.attempted_at ? time(n.attempted_at) : null,
    n.notified_at ? time(n.notified_at) : null];
}

export function decodeIncident(tuple, now) {
  if (!Array.isArray(tuple) || tuple.length !== 7 ||
      typeof tuple[1] !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(tuple[1]) ||
      Buffer.from(tuple[1], 'base64url').toString('base64url') !== tuple[1] ||
      !['o', 'r', 'd'].includes(tuple[2]) ||
      !Number.isSafeInteger(tuple[3]) || !id(tuple[4]) ||
      !tuple.slice(5).every((v) => v === null || Number.isSafeInteger(v))) return null;
  try {
    return validateNotification({ key: tuple[0], condition: Buffer.from(tuple[1], 'base64url').toString('hex'),
      state: { o: 'open', r: 'resolved', d: 'disputed' }[tuple[2]],
      observed_at: iso(tuple[3]), source_comment_id: tuple[4],
      ...(tuple[5] === null ? {} : { attempted_at: iso(tuple[5]) }),
      ...(tuple[6] === null ? {} : { notified_at: iso(tuple[6]) }),
    }, now);
  } catch { return null; }
}

export function mergeNotification(map, entry) {
  const old = map.get(entry.key);
  if (!old) { map.set(entry.key, entry); return; }
  if (time(entry.observed_at) < time(old.observed_at)) return;
  if (old.condition === entry.condition && old.state === entry.state) {
    // No rewrite merely to refresh a sighting; an acknowledgement survives it.
    // A genuinely newer send/attempt is a new receipt, however; retaining its
    // observation prevents a delayed older resolution from clearing it.
    const received = time(entry.notified_at ?? entry.attempted_at);
    const previous = time(old.notified_at ?? old.attempted_at);
    if (Number.isFinite(received) && (!Number.isFinite(previous) || received > previous || (received === previous && !old.notified_at && entry.notified_at))) map.set(entry.key, entry);
    return;
  }
  if (time(entry.observed_at) > time(old.observed_at)) {
    // A resolution or changed condition starts new state, without inheriting
    // the previous episode's delivery receipt (including on later recurrence).
    map.set(entry.key, entry);
    return;
  }
  // A contradictory observation does not undo an actual uncertain send. Keep
  // its delivery guard until a newer verified transition or receipt arrives.
  const uncertain = [old, entry].filter((n) => n.state === 'open' && n.attempted_at && !n.notified_at).sort((a, b) => time(b.attempted_at) - time(a.attempted_at));
  if (uncertain.length) { map.set(entry.key, uncertain[0]); return; }
  // Equal-time contradictions cannot establish that any notification was sent.
  map.set(entry.key, {
    key: entry.key, condition: [old.condition, entry.condition].sort()[0],
    state: 'disputed', observed_at: entry.observed_at,
    source_comment_id: entry.source_comment_id,
  });
}

function mergeResolutionGuard(map, guard) {
  const old = map.get(guard.key);
  // Acknowledged ordering boundaries must advance even when an ordinary
  // duplicate resolved sighting would preserve its earlier observation.
  if (!old || time(guard.observed_at) > time(old.observed_at) ||
      (time(guard.observed_at) === time(old.observed_at) && guard.condition === old.condition && guard.state === old.state)) {
    map.set(guard.key, guard);
  } else mergeNotification(map, guard);
}

export function notificationDecision(history, observation, now) {
  const current = validateNotification(observation, now);
  if (!current || !['open', 'resolved'].includes(current.state) || current.notified_at || current.attempted_at || current.source_comment_id || now - time(current.observed_at) > 300000) fail('Invalid/stale current notification observation');
  const old = validateNotification(history, now);
  const same = old?.key === current.key && old.condition === current.condition && old.state === current.state;
  const base = { key: current.key, condition: current.condition, should_notify: false, record_needed: !same };
  if (old && time(current.observed_at) < time(old.observed_at)) return { ...base, record_needed: false, reason: 'newer-history-recheck' };
  if (current.state === 'resolved') return { ...base, reason: 'currently-resolved' };
  if (same && old.notified_at) return { ...base, reason: 'already-notified' };
  if (same && old.attempted_at) return { ...base, reason: 'delivery-unconfirmed' };
  return { ...base, should_notify: true, record_needed: true, reason: !old ? 'unrecorded' : old.state === 'disputed' ? 'disputed-history' : old.state === 'resolved' ? 'recurred' : old.condition !== current.condition ? 'condition-changed' : 'unacknowledged' };
}

// Local-only observation facts and bindings never enter the shared v2 log.
// Normalize the known incident's DB timestamps before hashing so the existing
// second-precision receipt also covers Postgres's equivalent .000Z spelling.
function currentObservation(raw, now) {
  if (!object(raw)) return null;
  let notice = raw, facts;
  if (typeof raw.key === 'string' && raw.key.startsWith('twitch-expired-live:')) {
    const match = new RegExp(`^twitch-expired-live:(${UUID})$`).exec(raw.key);
    const f = raw.facts;
    if (!match || !object(f) || f.platform !== 'twitch' || f.id !== match[1] || typeof f.platform_video_id !== 'string' || !/^[0-9]{1,30}$/.test(f.platform_video_id) || !['live', 'ended', 'scheduled'].includes(f.status) || !Number.isFinite(time(f.expires_at))) return null;
    facts = { platform: 'twitch', id: f.id, platform_video_id: f.platform_video_id, status: f.status, expires_at: iso(time(f.expires_at)).replace('.000Z', 'Z') };
    const state = f.status === 'live' && time(f.expires_at) <= time(raw.observed_at) ? 'open' : 'resolved';
    if (raw.state !== state) return null;
    notice = { ...raw, condition: revision(facts) };
    delete notice.facts;
  }
  if (typeof raw.key === 'string' && raw.key.startsWith('review-incomplete:')) {
    const match = new RegExp(`^review-incomplete:(${UUID})$`).exec(raw.key), f = raw.facts;
    if (!match || !object(f) || f.stream_id !== match[1] || !/^(?:[a-f0-9]{32}|[a-f0-9]{64})$/.test(f.host_revision ?? '') ||
        !Array.isArray(f.blockers) || f.blockers.length > 8 || !f.blockers.every((b) => typeof b === 'string' && /^[a-z][a-z0-9_:-]{0,63}$/.test(b)) ||
        typeof f.in_scope !== 'boolean' || typeof f.review_complete !== 'boolean' ||
        (f.review_complete && (!f.in_scope || f.blockers.length))) return null;
    const state = !f.in_scope || f.review_complete ? 'resolved' : 'open';
    if (raw.state !== state || (state === 'open' && !f.blockers.length)) return null;
    facts = { ...f, blockers: [...new Set(f.blockers)].sort() };
    notice = { ...raw, condition: revision({ host_revision: f.host_revision, blockers: facts.blockers }) };
    delete notice.facts;
  }
  const valid = validateNotification(notice, now);
  if (!valid || !['open', 'resolved'].includes(valid.state) || valid.notified_at || valid.attempted_at || valid.source_comment_id || now - time(valid.observed_at) > 300000) return null;
  return { notice: valid, facts };
}

function matchesIncident(entry, observation) {
  const facts = observation.facts;
  const [stream, facet] = entry.key.split('|');
  if (facet === 'review') return observation.notice.key === `review-incomplete:${stream}` && facts?.stream_id === stream
    && entry.value.owner === 'cursor-scheduled' && canonical(entry.value.blockers) === canonical(facts.blockers)
    && ((typeof entry.value.run_id === 'string' && Boolean(entry.value.run_id.trim()) && entry.value.run_id.length <= 120)
      || (typeof entry.value.run_url === 'string' && /^https:\/\/[^\s]+$/.test(entry.value.run_url) && entry.value.run_url.length <= 400));
  if (!facts) return true;
  if (observation.notice.key.startsWith('review-incomplete:')) return false;
  const v = entry.value;
  // Require the external row and video identifiers in the actual finding;
  // merely copying a suppressible incident key onto another row is unsafe.
  const sameAliases = (aliases, expected) => aliases.some((key) => v[key] !== undefined) && aliases.every((key) => v[key] === undefined || v[key] === expected);
  return sameAliases(['row', 'id', 'external_stream_id'], facts.id)
    && sameAliases(['vid', 'platform_video_id', 'db_temp'], facts.platform_video_id)
    && (v.platform === undefined || v.platform === 'twitch')
    && v.status === facts.status && time(v.expires_at) === time(facts.expires_at);
}

function postDecision(history, observation, pending) {
  if (pending) return { should_post: false, reason: 'history-incomplete' };
  const current = observation.notice;
  if (!history) return { should_post: current.state === 'open', reason: current.state === 'open' ? 'unrecorded' : 'unrecorded-resolution' };
  const same = history.condition === current.condition && history.state === current.state;
  if (time(current.observed_at) < time(history.observed_at) || (!same && time(current.observed_at) === time(history.observed_at))) return { should_post: false, reason: 'newer-history-recheck' };
  // A GitHub comment is evidence of a prior incident post, not a DM receipt.
  if (same && id(history.source_comment_id)) return { should_post: false, reason: 'already-reported' };
  return { should_post: true, reason: current.state === 'resolved' ? 'currently-resolved' : history.state === 'resolved' ? 'recurred' : 'condition-changed' };
}

function retainIncidents(history, guards, metadata, compressed) {
  const next = { ...metadata };
  if (guards.size > 6) fail('Incident capacity exceeded; preserve body/cursor and reconcile current states');
  if (guards.size) next.resolution_guards = [...guards.values()].sort((a, b) => a.key.localeCompare(b.key)).map(encodeIncident);
  // A forward-folded resolution is an ordering guard, outside the ordinary
  // twelve-subject cache. Never prune it before reading its source comment.
  const deliveryPriority = (n) => n.state === 'open' && n.attempted_at && !n.notified_at ? 0 : n.state === 'open' && n.notified_at ? 1 : 2;
  const candidates = [...history.values()].filter((n) => canonical(n) !== canonical(guards.get(n.key)))
    .sort((a, b) => deliveryPriority(a) - deliveryPriority(b) || time(b.observed_at) - time(a.observed_at) || a.key.localeCompare(b.key));
  const unresolved = candidates.filter((n) => n.state !== 'resolved');
  if (unresolved.length > 12) fail('Incident capacity exceeded; preserve body/cursor and reconcile current states');
  const retained = [...unresolved, ...candidates.filter((n) => n.state === 'resolved')].slice(0, 12);
  next.omitted += candidates.length - retained.length;
  const wire = compressed || retained.length > 6 || guards.size > 0;
  const field = wire ? 'incident_history' : 'notifications';
  if (retained.length) next[field] = retained.map((n) => wire ? encodeIncident(n) : n);
  while (bytes(next) > 3072 && retained.at(-1)?.state === 'resolved') {
    retained.pop(); next[field].pop(); next.omitted++;
  }
  if (bytes(next) > 3072) fail('Incident capacity exceeded; preserve body/cursor and reconcile current states');
  return next;
}

function boundIncidentPosts(posting, observations, history, guards, metadata) {
  const projected = new Map(history);
  // Verified resolutions in this same comment free space before new subjects
  // are admitted. Never authorize a post known to overflow retained history.
  const ordered = [...observations].filter(([key, current]) => current && posting.get(key).should_post)
    .sort(([, a], [, b]) => Number(a.notice.state !== 'resolved') - Number(b.notice.state !== 'resolved'));
  for (const [key, current] of ordered) {
    const candidate = new Map(projected);
    // Reserve a full-size future GitHub ID and metadata before authorizing a
    // post/alert; ordering guards share the existing 3 KiB body budget.
    mergeNotification(candidate, { ...current.notice, source_comment_id: '99999999999999999999',
      // Size reservation only: never emitted as a delivery receipt.
      ...(current.notice.state === 'open' ? { attempted_at: current.notice.observed_at, notified_at: current.notice.observed_at } : {}) });
    try {
      retainIncidents(candidate, guards, { ...metadata, compacted_count: Number.MAX_SAFE_INTEGER,
        last_comment_id: '99999999999999999999', entries: [], omitted: Number.MAX_SAFE_INTEGER - 64 }, true);
    } catch {
      posting.set(key, { should_post: false, reason: 'incident-capacity' });
      continue;
    }
    projected.clear();
    for (const [k, v] of candidate) projected.set(k, v);
  }
}

function proposedComment(proposal, observations, entries, history, pending, now, guards, metadata) {
  if (!object(proposal) || (proposal.protocol !== undefined && proposal.protocol !== PROTOCOL) || typeof proposal.run_id !== 'string' || !proposal.run_id.trim() || proposal.run_id.length > 120 || !Array.isArray(proposal.entries) || proposal.entries.length > 8 || (proposal.notifications !== undefined && (!Array.isArray(proposal.notifications) || proposal.notifications.length > 6))) fail('Invalid/unbounded proposed comment');
  if (new Set(proposal.entries.map((e) => e?.key)).size !== proposal.entries.length) fail('Duplicate proposed entry key');
  const posting = new Map([...observations].map(([key, current]) => [key, current ? postDecision(history.get(key), current, pending) : { should_post: false, reason: 'invalid-current-observation' }]));
  for (const [key, current] of observations) {
    if (!current || !posting.get(key).should_post || current.notice.state !== 'open' || !key.startsWith('review-incomplete:')) continue;
    const paired = proposal.entries.some((raw) => {
      const entry = object(raw) && validateEntry(Object.fromEntries(Object.entries(raw).filter(([name]) => name !== 'incident_key')), now);
      return raw?.incident_key === key && entry && entry.source_comment_id === undefined && entry.status === 'unresolved' && matchesIncident(entry, current);
    });
    if (!paired) posting.set(key, { should_post: false, reason: 'missing-review-handoff' });
  }
  boundIncidentPosts(posting, observations, history, guards, metadata);
  const accepted = [], notices = new Map(), decisions = [];
  for (const raw of proposal.entries) {
    const entry = object(raw) && validateEntry(Object.fromEntries(Object.entries(raw).filter(([key]) => key !== 'incident_key')), now);
    const binding = raw?.incident_key;
    let decision;
    if (!entry || entry.source_comment_id !== undefined) decision = { should_post: false, reason: 'invalid-proposed-entry' };
    else if (['worker', 'review'].includes(entry.key.split('|')[1]) || binding !== undefined) {
      const current = observations.get(binding);
      decision = !current || !matchesIncident(entry, current) ? { should_post: false, reason: 'missing-or-invalid-incident-binding' } : posting.get(binding);
    } else {
      const old = entries.get(entry.key);
      const same = old && old.revision === entry.revision && canonical(old.value) === canonical(entry.value) && outcome(old.status) === outcome(entry.status);
      decision = { should_post: !same, reason: same ? 'duplicate-evidence' : 'novel-evidence' };
    }
    decisions.push({ key: raw?.key ?? null, ...(binding === undefined ? {} : { incident_key: binding }), ...decision });
    if (decision.should_post) accepted.push(entry);
  }
  // Record a verified new state even without an external notification. This
  // gives the next run a durable GitHub receipt without fabricating a DM send.
  for (const [key, current] of observations) if (posting.get(key).should_post) notices.set(key, current.notice);
  const receiptKeys = new Set();
  for (const raw of proposal.notifications ?? []) {
    if (receiptKeys.has(raw?.key)) fail('Duplicate proposed notification');
    receiptKeys.add(raw?.key);
    const receipt = validateNotification(raw, now, true), current = observations.get(raw?.key), old = history.get(raw?.key);
    const same = old && old.condition === current?.notice.condition && old.state === current?.notice.state;
    const received = time(receipt?.notified_at ?? receipt?.attempted_at), previous = time(old?.notified_at ?? old?.attempted_at);
    const newer = Number.isFinite(received) && (!same || !Number.isFinite(previous) || received > previous || (received === previous && !old.notified_at && receipt.notified_at));
    // Only a recorded delivery in this same episode can justify retaining an
    // older observation. New episodes cannot inherit an earlier send receipt.
    const receiptObserved = time(receipt?.observed_at), currentObserved = time(current?.notice.observed_at);
    const observationMatches = receiptObserved === currentObserved || (same && Number.isFinite(previous) && receiptObserved >= time(old.observed_at) && receiptObserved <= currentObserved);
    const valid = !pending && receipt && current && receipt.source_comment_id === undefined && receipt.condition === current.notice.condition && receipt.state === current.notice.state && observationMatches && (!old || receiptObserved >= time(old.observed_at)) && (!same || !old.attempted_at || !receipt.notified_at || time(receipt.notified_at) >= time(old.attempted_at)) && (posting.get(receipt.key).should_post || posting.get(receipt.key).reason === 'already-reported') && newer;
    decisions.push({ key: raw?.key ?? null, should_post: Boolean(valid), reason: valid ? 'receipt-update' : 'invalid-or-unchanged-receipt' });
    if (valid) notices.set(receipt.key, receipt);
  }
  const comment = { protocol: PROTOCOL, run_id: proposal.run_id, entries: accepted };
  if (notices.size) comment.notifications = [...notices.values()];
  const shouldPost = accepted.length > 0 || notices.size > 0;
  const commentBody = shouldPost ? JSON.stringify(comment) : null;
  if (commentBody && bytes(commentBody) > 2048) fail('Proposed output exceeds 2048 bytes');
  return { should_post: shouldPost, comment_body: commentBody, posting_decisions: decisions, incident_posting_decisions: [...posting].map(([key, decision]) => ({ key, ...decision })) };
}

// Capacity recovery is resolution-only. Fresh typed facts can establish that a
// retained incident ended even when an unread tail cannot yet fit in the body.
// Posting the returned comment does not itself alter the body or its cursor.
export function resolutionComment(input) {
  if (!object(input) || bytes(input) > 65536) fail('Invalid/unbounded resolution input');
  if (input.resolution_receipt !== undefined) fail('Recovery requires original pre-acknowledgement inputs');
  const { body, now, notifications: history, retainedHistory, guards } = readHistory(input);
  if (body.protocol !== PROTOCOL) fail('Recovery requires v2 history');
  if ((body.notifications ?? []).some((n) => !validateNotification(n, now) || !id(n.source_comment_id))) fail('Invalid recovery history');
  if (typeof input.run_id !== 'string' || !input.run_id.trim() || input.run_id.length > 120) fail('Invalid recovery run ID');
  if (!Array.isArray(input.observations) || input.observations.length > 6 || new Set(input.observations.map((n) => n?.key)).size !== input.observations.length) fail('Invalid/unbounded recovery observations');
  const notices = [], decisions = [];
  for (const raw of input.observations) {
    const current = currentObservation(raw, now);
    if (!current?.facts || current.notice.state !== 'resolved' || !retainedHistory.has(current.notice.key)) fail('Recovery requires fresh typed resolution of a retained incident');
    const initial = postDecision(retainedHistory.get(current.notice.key), current, false);
    const afterPage = postDecision(history.get(current.notice.key), current, false);
    const decision = initial.should_post ? initial : afterPage;
    decisions.push({ key: current.notice.key, ...decision });
    if (decision.should_post) notices.push(current.notice);
  }
  const commentBody = notices.length ? JSON.stringify({ protocol: PROTOCOL, run_id: input.run_id, entries: [], notifications: notices }) : null;
  if (commentBody && bytes(commentBody) > 2048) fail('Proposed output exceeds 2048 bytes');
  const result = { should_post: Boolean(commentBody), comment_body: commentBody, posting_decisions: [], incident_posting_decisions: decisions };
  if (!commentBody) return result;
  // Simulate acknowledgement against the SAME validated tail that failed
  // ordinary compaction, applying all resolutions together before capacity.
  // The placeholder is only a worst-case size reservation, never output.
  const projected = new Map(history), projectedGuards = new Map(guards);
  for (const notice of mergeResolutionReceipt({ id: '99999999999999999999', body: commentBody }, input.observations, projected, now)) {
    projectedGuards.set(notice.key, notice);
  }
  retainIncidents(projected, projectedGuards, { protocol: PROTOCOL, day: input.day,
    keeper: 'grok-bot:tsukimi-next-full-sweep', updated_at: iso(now), entries: [],
    compacted_count: Number.MAX_SAFE_INTEGER, last_comment_id: '99999999999999999999', omitted: Number.MAX_SAFE_INTEGER - 64 }, true);
  return result;
}

function mergeResolutionReceipt(receipt, observations, history, now) {
  if (!object(receipt) || !id(receipt.id) || typeof receipt.body !== 'string' || bytes(receipt.body) > 2048) fail('Invalid resolution receipt');
  let data;
  try { data = JSON.parse(receipt.body); } catch { fail('Invalid resolution receipt'); }
  if (!object(data) || data.protocol !== PROTOCOL || typeof data.run_id !== 'string' || !data.run_id.trim() || data.run_id.length > 120 || !Array.isArray(data.entries) || data.entries.length || !Array.isArray(data.notifications) || !data.notifications.length || data.notifications.length > 6) fail('Invalid resolution receipt');
  if (!Array.isArray(observations) || observations.length > 6 || new Set(observations.map((n) => n?.key)).size !== observations.length) fail('Invalid resolution receipt observations');
  const current = new Map(observations.map((n) => [n.key, currentObservation(n, now)])), seen = new Set(), merged = [];
  for (const raw of data.notifications) {
    const notice = validateNotification(raw, now, true), observation = current.get(raw?.key), old = history.get(raw?.key);
    if (!notice || seen.has(notice.key) || notice.state !== 'resolved' || notice.source_comment_id !== undefined ||
        !observation?.facts || canonical(notice) !== canonical(observation.notice) || !old ||
        time(notice.observed_at) < time(old.observed_at) ||
        (old.state !== 'resolved' && time(notice.observed_at) === time(old.observed_at))) fail('Resolution receipt must match fresh typed facts and known history');
    seen.add(notice.key);
    const saved = { ...notice, source_comment_id: receipt.id };
    mergeResolutionGuard(history, saved);
    merged.push(saved);
  }
  return merged;
}

export function validateEntry(e, now) {
  if (!object(e) || bytes(e) > 1024) return null;
  const match = typeof e.key === 'string' && KEY.exec(e.key);
  if (!match || (['classification', 'review'].includes(match[2])) !== (match[3] === '-')) return null;
  if (!HEX.test(e.revision ?? '') || !STATES.has(e.status)) return null;
  const observed = time(e.observed_at), until = time(e.valid_until);
  const facetTtl = match[2] === 'worker' ? 1200000 : match[2] === 'identity' ? 86400000 : match[2] === 'availability' ? 300000 : 3600000;
  const ttl = Math.min(facetTtl, ['unresolved', 'pending_worker', 'disputed'].includes(e.status) ? 1200000 : Infinity);
  if (!Number.isFinite(observed) || !Number.isFinite(until) || observed > now || until <= now || until <= observed || until - observed > ttl) return null;
  if (!object(e.value) || bytes(e.value) > 512 || typeof e.evidence !== 'string' || !e.evidence.trim() || bytes(e.evidence) > 400) return null;
  if (e.supersedes !== undefined && !HEX.test(e.supersedes)) return null;
  if (e.notified_at !== undefined && (!Number.isFinite(time(e.notified_at)) || time(e.notified_at) > now || time(e.notified_at) < observed)) return null;
  if (e.status === 'pending_worker') {
    if (match[2] !== 'worker') return null;
    const attempt = time(e.worker_attempt_at), recheck = time(e.recheck_after);
    if (!Number.isFinite(attempt) || !Number.isFinite(recheck) || attempt > observed || recheck < attempt + 1200000) return null;
  }
  if (e.source_comment_id !== undefined && !id(e.source_comment_id)) return null;
  const allowed = ['key', 'revision', 'status', 'observed_at', 'valid_until', 'value', 'evidence', 'supersedes', 'notified_at', 'worker_attempt_at', 'recheck_after', 'source_comment_id'];
  return Object.fromEntries(allowed.filter((k) => e[k] !== undefined).map((k) => [k, e[k]]));
}

export function mergeEntry(map, entry, now, stats) {
  const old = map.get(entry.key);
  if (!old) { map.set(entry.key, entry); return; }
  if (old.revision === entry.revision && canonical(old.value) === canonical(entry.value) && outcome(old.status) === outcome(entry.status)) {
    stats.duplicates++;
    // A duplicate observation cannot prolong the original evidence lifetime.
    if (!old.notified_at && entry.notified_at) map.set(entry.key, { ...old, notified_at: entry.notified_at });
    return;
  }
  if (entry.supersedes === old.revision && time(entry.observed_at) >= time(old.observed_at)) {
    map.set(entry.key, entry);
    return;
  }
  stats.conflicts++;
  const observed = Math.max(time(old.observed_at), time(entry.observed_at));
  const disputed = {
    ...old,
    status: 'disputed',
    observed_at: iso(observed),
    valid_until: iso(Math.min(time(old.valid_until), time(entry.valid_until), observed + 1200000)),
    evidence: `Conflicting evidence in comments ${old.source_comment_id ?? 'unknown'} and ${entry.source_comment_id ?? 'unknown'}; fresh revalidation required.`,
  };
  delete disputed.notified_at;
  const valid = validateEntry(disputed, now);
  if (valid) map.set(entry.key, valid); else map.delete(entry.key);
}

function readHistory(input) {
  if (!object(input) || bytes(input) > 65536) fail('Invalid input or input exceeds 64 KiB');
  const now = time(input.now ?? new Date().toISOString());
  if (!Number.isFinite(now)) fail('Invalid now timestamp');
  if (bytes(input.body) > 3072) fail('Body exceeds 3072 bytes');
  const body = typeof input.body === 'string' ? JSON.parse(input.body) : input.body;
  if (!object(body) || ![PROTOCOL, 'tsubaki-daily-sync/v1'].includes(body.protocol)) fail('Unknown body protocol');
  if (!/^\d{4}-\d\d-\d\d$/.test(input.day ?? '') || !Number.isFinite(time(`${input.day}T00:00:00Z`)) || body.day !== input.day) fail('Day mismatch');
  const m = body.compacted_count, total = input.total;
  if (!Number.isSafeInteger(m) || m < 0 || !Number.isSafeInteger(total) || total < m) fail('Invalid/decreasing cursor');
  if ((m === 0 && body.last_comment_id !== null) || (m > 0 && !id(body.last_comment_id))) fail('Invalid last-comment anchor');
  if (body.protocol !== PROTOCOL && m > 0 && total === m && !input.comments?.length && (input.anchor?.position !== m || String(input.anchor?.id) !== String(body.last_comment_id))) fail('Migration requires a verified anchor');
  const stats = { duplicates: 0, conflicts: 0, rejected: 0 };
  const map = new Map();
  const notifications = new Map();
  const guards = new Map();
  let omitted = Number.isSafeInteger(body.omitted) && body.omitted >= 0 ? body.omitted : 0;
  if (body.protocol === PROTOCOL) {
    if (!Array.isArray(body.entries) || body.entries.length > 6) fail('Invalid compact entries');
    if (body.notifications !== undefined && (!Array.isArray(body.notifications) || body.notifications.length > 6)) fail('Invalid compact notifications');
    if (body.incident_history !== undefined && (body.notifications !== undefined || !Array.isArray(body.incident_history) || body.incident_history.length > 12)) fail('Invalid compact incident history');
    for (const raw of body.entries) {
      const entry = validateEntry(raw, now);
      if (entry && id(entry.source_comment_id)) mergeEntry(map, entry, now, stats);
      else stats.rejected++;
    }
    for (const raw of body.notifications ?? []) {
      const notification = validateNotification(raw, now);
      if (notification && id(notification.source_comment_id)) mergeNotification(notifications, notification);
      else stats.rejected++;
    }
    for (const raw of body.incident_history ?? []) {
      const notification = decodeIncident(raw, now);
      // Corrupt durable history must not disappear and authorize another send.
      if (!notification || notifications.has(notification.key)) fail('Invalid compact incident history');
      mergeNotification(notifications, notification);
    }
    if (body.resolution_guards !== undefined && (!Array.isArray(body.resolution_guards) || body.resolution_guards.length > 6)) fail('Invalid resolution guards');
    for (const raw of body.resolution_guards ?? []) {
      const notice = decodeIncident(raw, now);
      if (!notice || notice.state !== 'resolved' || guards.has(notice.key)) fail('Invalid resolution guards');
      guards.set(notice.key, notice);
      mergeResolutionGuard(notifications, notice);
    }
  }
  const retainedHistory = new Map(notifications);
  let cursor = m, last = body.last_comment_id, observedTotal = total;
  const consumedIds = new Set();
  if (total > m || input.comments?.length) {
    const page = Math.floor(m / 5) + 1, offset = (page - 1) * 5;
    const comments = input.comments;
    if (input.page !== page || !Array.isArray(comments) || comments.length > 5) fail('Wrong/unbounded comment page');
    if (comments.length < Math.min(5, total - offset)) fail('Truncated comment page');
    if (comments.some((c) => !object(c) || !id(c.id)) || new Set(comments.map((c) => String(c.id))).size !== comments.length) fail('Invalid/duplicate comment IDs');
    if (m > 0) {
      const previous = m - 1 - offset;
      const anchor = previous >= 0 ? comments[previous]?.id : input.anchor?.position === m ? input.anchor.id : undefined;
      if (String(anchor) !== String(last)) fail('Missing/mismatched anchor');
    }
    observedTotal = Math.max(total, offset + comments.length);
    for (const comment of comments.slice(m - offset)) {
      cursor++;
      last = comment.id;
      consumedIds.add(String(comment.id));
      let data;
      try { if (typeof comment.body !== 'string' || bytes(comment.body) > 2048) throw new Error(); data = JSON.parse(comment.body); } catch { stats.rejected++; continue; }
      if (!object(data) || data.protocol !== PROTOCOL || typeof data.run_id !== 'string' || !data.run_id.trim() || data.run_id.length > 120 || !Array.isArray(data.entries) || data.entries.length > 8 || (data.notifications !== undefined && (!Array.isArray(data.notifications) || data.notifications.length > 6))) { stats.rejected++; continue; }
      for (const raw of data.entries) {
        const entry = validateEntry(raw, now);
        if (!entry) { stats.rejected++; continue; }
        mergeEntry(map, { ...entry, source_comment_id: comment.id }, now, stats);
      }
      for (const raw of data.notifications ?? []) {
        const notification = object(raw) && validateNotification({ ...raw, source_comment_id: comment.id }, now, true);
        if (notification) mergeNotification(notifications, notification);
        else stats.rejected++;
      }
    }
  }
  for (const [key, notice] of guards) if (consumedIds.has(String(notice.source_comment_id))) guards.delete(key);
  // Only the actual acknowledgement of a resolution-only comment may be
  // folded ahead of the tail. Its source ID is retained; unread comment
  // positions are never skipped. Later chronological consumption is idempotent.
  if (input.resolution_receipt !== undefined) {
    const merged = mergeResolutionReceipt(input.resolution_receipt, input.observations, notifications, now);
    if (!consumedIds.has(String(input.resolution_receipt.id)) && String(body.last_comment_id) !== String(input.resolution_receipt.id)) {
      for (const notice of merged) guards.set(notice.key, notice);
    }
  }
  if (guards.size) observedTotal = Math.max(observedTotal, cursor + 1);
  return { now, body, stats, map, notifications, guards, retainedHistory, cursor, last, observedTotal, omitted };
}

export function compact(input) {
  const { now, body, stats, map, notifications, guards, cursor, last, observedTotal, omitted } = readHistory(input);
  // Newest entries within each priority, with a deterministic key tie-break.
  const priority = (e) => ['disputed', 'unresolved', 'pending_worker'].includes(e.status) ? 0 : 1;
  const candidates = [...map.values()].sort((a, b) => priority(a) - priority(b) || time(b.observed_at) - time(a.observed_at) || a.key.localeCompare(b.key));
  const metadata = { protocol: PROTOCOL, day: input.day, keeper: 'grok-bot:tsukimi-next-full-sweep', compacted_count: cursor, last_comment_id: last, updated_at: iso(now), entries: [], omitted };
  // Keep all unresolved states, including unacknowledged GitHub posts. Only
  // verified resolved states may be dropped. An exhausted finite ledger stops
  // compaction before advancing the cursor instead of forgetting an incident.
  const next = retainIncidents(notifications, guards, metadata, body.incident_history !== undefined);
  for (const entry of candidates) {
    next.entries.push(entry);
    if (next.entries.length > 6 || bytes(next) > 3072) { next.entries.pop(); next.omitted++; }
  }
  // Reserve room if the omitted counter grew across a digit boundary.
  while (bytes(next) > 3072 && next.entries.length) { next.entries.pop(); next.omitted++; }
  if (bytes(next) > 3072) fail('Metadata exceeds body budget');
  const withoutClock = ({ updated_at: _updated, ...rest }) => rest;
  const changed = canonical(withoutClock(next)) !== canonical(withoutClock(body));
  const result = { changed, compacted_count: cursor, last_comment_id: last, pending: observedTotal > cursor, entries: next.entries.length, bytes: bytes(next), ...stats };
  const observations = new Map();
  if (input.observations !== undefined) {
    if (!Array.isArray(input.observations) || input.observations.length > 6 || new Set(input.observations.map((n) => n?.key)).size !== input.observations.length) fail('Invalid/unbounded current notifications');
    result.notification_decisions = input.observations.map((current) => {
      const normalized = currentObservation(current, now);
      observations.set(current?.key, normalized);
      if (!normalized) {
        if (input.proposed_comment === undefined) fail('Invalid/stale current notification observation');
        return { key: current?.key ?? null, should_notify: false, record_needed: false, reason: 'invalid-current-observation' };
      }
      const decision = notificationDecision(notifications.get(current.key), normalized.notice, now);
      // Expired temporary rows are excluded by the web queries. This condition
      // alone is historical maintenance, not a current broken LIVE indicator.
      // A separately evidenced live-state failure has its own incident key.
      if (normalized.facts?.platform === 'twitch') return { ...decision, should_notify: false, reason: decision.should_notify ? 'historical-maintenance' : decision.reason };
      if (normalized.notice.key.startsWith('review-incomplete:')) return { ...decision, should_notify: false, reason: 'scheduled-recovery-handoff' };
      // An unread transition makes historical suppression unsafe. It must not
      // hide an actionable incident established by a fresh current check.
      return result.pending && decision.reason !== 'delivery-unconfirmed' ? { ...notificationDecision(undefined, normalized.notice, now), reason: 'history-incomplete' } : decision;
    });
  }
  if (input.proposed_comment !== undefined) {
    Object.assign(result, proposedComment(input.proposed_comment, observations, map, notifications, result.pending, now, guards, metadata));
  }
  if (result.notification_decisions) {
    const posted = new Map((result.incident_posting_decisions ?? []).map((d) => [d.key, d]));
    // Preserve independently justified alerts during a backlog, but only an
    // actually accepted same-comment resolution may release ledger capacity.
    const admission = new Map(result.notification_decisions.map((d) => [d.key,
      { should_post: Boolean(posted.get(d.key)?.should_post || (observations.get(d.key)?.notice.state === 'open' && d.should_notify)) }]));
    boundIncidentPosts(admission, observations, notifications, guards, metadata);
    result.notification_decisions = result.notification_decisions.map((decision) => admission.get(decision.key)?.reason === 'incident-capacity'
      ? { ...decision, should_notify: false, reason: 'incident-capacity' } : decision);
  }
  if (changed) result.body = JSON.stringify(next);
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const buffer = Buffer.alloc(65537);
    let used = 0;
    while (used < buffer.length) {
      const count = readSync(0, buffer, used, buffer.length - used);
      if (!count) break;
      used += count;
    }
    if (used > 65536) fail('Input exceeds 64 KiB');
    const raw = buffer.subarray(0, used).toString('utf8');
    const input = JSON.parse(raw);
    console.log(JSON.stringify(input.operation === 'assess-external-chips' ? { decisions: assessExternalChips(input) } : input.operation === 'propose-resolution' ? resolutionComment(input) : compact(input)));
  } catch (error) {
    console.error(`daily-sync: ${error.message}`);
    process.exitCode = 1;
  }
}
