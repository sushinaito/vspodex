// Argument validation and the pure refusal rules of the four operator repair
// commands. Store behaviour and PostgreSQL/D1 parity are proven in
// scripts/d1-migration/worker-commands-operator-repairs.test.mjs.
//
// Failure modes fixed before implementation:
//  - a malformed, ambiguous or upper-case identifier, a duplicate flag, an
//    unknown flag or `--apply` without a change is refused before any I/O;
//  - youtube-status-mode refuses every transition the runbook forbids
//    (legacy after strict activation, a stale generation, a switch from an
//    unpaused fast/fallback generation, opening without drain attestation,
//    leaving maintenance without a fresh reconciliation of the current
//    generation, initial activation outside the drained fresh-Pacific-day
//    window) and names the rule and the reason;
//  - end-and-hide-stream refuses any row the documented repair would not touch
//    (not live, hidden, end already evidenced, no start, end before start or
//    in the future);
//  - collaborator-delete keeps the stream-deletion approver's guards (reason
//    and evidence of at least 12 characters, `--approved-by` to apply).
import { describe, expect, test, vi } from 'vitest';
vi.mock('../lib/db', () => ({ db: () => { throw new Error('no database in unit tests'); } }));
import { parseYouTubeStatusModeArgs, planYouTubeStatusMode } from './youtube-status-mode';
import { parseExternalLiveControlArgs } from './external-live-control';
import { checkEndAndHide, parseEndAndHideStreamArgs } from './end-and-hide-stream';
import { parseCollaboratorDeleteArgs } from './collaborator-delete';
import type { GhostStream, YouTubeStatusControl } from '../lib/commands/operator-repair-store';

describe('youtube-status-mode arguments', () => {
  test('no arguments shows the control row', () => {
    expect(parseYouTubeStatusModeArgs([])).toEqual({ transition: null, apply: false });
  });
  test('a transition names the generation, mode and pause state; drain and apply are explicit', () => {
    expect(parseYouTubeStatusModeArgs(['--generation', '9', '--mode', 'fallback', '--paused'])).toEqual({
      transition: { generation: 9, mode: 'fallback', paused: true, drained: false }, apply: false });
    expect(parseYouTubeStatusModeArgs(['--mode', 'fast', '--unpaused', '--drained', '--generation', '0', '--apply'])).toEqual({
      transition: { generation: 0, mode: 'fast', paused: false, drained: true }, apply: true });
  });
  test.each([
    [['--apply']], [['--drained']], [['--generation', '9']], [['--generation', '9', '--mode', 'fallback']],
    [['--generation', '9', '--mode', 'fallback', '--paused', '--unpaused']], [['--generation', '9', '--mode', 'fallback', '--paused', '--paused']],
    [['--generation', '09', '--mode', 'fallback', '--paused']], [['--generation', '-1', '--mode', 'fallback', '--paused']],
    [['--generation', '1.5', '--mode', 'fallback', '--paused']], [['--generation', '9007199254740992', '--mode', 'fallback', '--paused']],
    [['--generation', '9', '--mode', 'Fallback', '--paused']], [['--generation', '9', '--mode', 'off', '--paused']],
    [['--generation', '9', '--generation', '9', '--mode', 'fallback', '--paused']], [['--generation', '9', '--mode', 'fallback', '--paused', '--force']],
    [['--generation']], [['show']],
  ])('refuses %j', (args) => {
    expect(() => parseYouTubeStatusModeArgs(args)).toThrow(/youtube-status-mode argument/);
  });
});

describe('youtube-status-mode refusal rules', () => {
  // 2026-09-28 Pacific midnight is 07:00:00Z.
  const NOW = '2026-09-28T14:30:00.000000Z', MIDNIGHT = Date.parse('2026-09-28T07:00:00Z');
  const control = (over: Partial<YouTubeStatusControl> = {}): YouTubeStatusControl => ({
    mode: 'fallback', generation: 9, enteredAt: '2026-09-25T07:05:32.000000Z', dispatchPaused: false, dispatchPausedAt: null,
    strictSince: '2026-09-25', reconciledGeneration: null, reconciledAt: null, ...over });
  const ask = (over: Partial<{ generation: number; mode: YouTubeStatusControl['mode']; paused: boolean; drained: boolean }> = {}) =>
    ({ generation: 9, mode: 'fallback' as const, paused: true, drained: false, ...over });
  const rule = (c: YouTubeStatusControl, t: ReturnType<typeof ask>, now = NOW) => planYouTubeStatusMode(c, now, t).refused?.rule ?? null;
  const at = (ms: number) => new Date(ms).toISOString().replace('Z', '000Z');

  test('pausing the current mode needs no drain and plans the next generation', () => {
    const plan = planYouTubeStatusMode(control(), NOW, ask());
    expect(plan.refused).toBeNull();
    expect(plan.planned).toEqual({ generation: 10, mode: 'fallback', dispatchPaused: true, enteredAt: '2026-09-25T07:05:32.000000Z',
      dispatchPausedAt: 'at commit', strictSince: '2026-09-25' });
  });
  test('a stale generation is refused: the generation is the compare-and-swap token', () => {
    expect(rule(control(), ask({ generation: 8 }))).toBe('stale-generation');
  });
  test('legacy is refused after strict activation, paused or not, drained or not', () => {
    for (const paused of [true, false]) for (const drained of [true, false]) {
      expect(rule(control({ dispatchPaused: true, dispatchPausedAt: '2026-09-28T14:00:00.000000Z' }), ask({ mode: 'legacy', paused, drained }))).toBe('legacy-after-activation');
    }
    expect(planYouTubeStatusMode(control(), NOW, ask({ mode: 'legacy' })).refused!.reason).toMatch(/never return to legacy/i);
  });
  test('a fast/fallback generation must be paused and drained before switching modes', () => {
    expect(rule(control({ mode: 'fast' }), ask({ paused: false, drained: true }))).toBe('pause-before-switch');
    expect(rule(control({ mode: 'fast' }), ask({ paused: true, drained: true }))).toBe('pause-before-switch');
    const paused = control({ mode: 'fast', dispatchPaused: true, dispatchPausedAt: '2026-09-28T14:00:00.000000Z' });
    expect(rule(paused, ask({ paused: false }))).toBe('drain-not-attested');
    expect(rule(paused, ask({ paused: false, drained: true }))).toBeNull();
    expect(planYouTubeStatusMode(paused, NOW, ask({ paused: false, drained: true })).planned).toMatchObject({
      generation: 10, mode: 'fallback', dispatchPaused: false, enteredAt: 'at commit', dispatchPausedAt: null });
  });
  test('unpausing the same mode needs drain attestation', () => {
    const paused = control({ dispatchPaused: true, dispatchPausedAt: '2026-09-28T14:00:00.000000Z' });
    expect(rule(paused, ask({ paused: false }))).toBe('drain-not-attested');
    expect(rule(paused, ask({ paused: false, drained: true }))).toBeNull();
  });
  test('emergency paused maintenance is allowed from any strict mode without drain', () => {
    expect(rule(control({ mode: 'fast' }), ask({ mode: 'maintenance' }))).toBeNull();
    expect(rule(control(), ask({ mode: 'maintenance' }))).toBeNull();
    expect(rule(control(), ask({ mode: 'maintenance', paused: false }))).toBe('pause-before-switch');
  });
  test('leaving maintenance needs a reconciliation of the current generation within ten minutes', () => {
    const maint = (over: Partial<YouTubeStatusControl> = {}) => control({ mode: 'maintenance', ...over });
    const out = ask({ mode: 'fallback', paused: false, drained: true });
    expect(rule(maint(), out)).toBe('reconciliation-required');
    expect(rule(maint({ reconciledGeneration: 8, reconciledAt: '2026-09-28T14:29:00.000000Z' }), out)).toBe('reconciliation-required');
    expect(rule(maint({ reconciledGeneration: 9, reconciledAt: '2026-09-28T14:19:59.999999Z' }), out)).toBe('reconciliation-required');
    expect(rule(maint({ reconciledGeneration: 9, reconciledAt: '2026-09-28T14:20:00.000000Z' }), out)).toBeNull();
    expect(rule(maint({ reconciledGeneration: 9, reconciledAt: '2026-09-28T14:29:00.000000Z' }), ask({ mode: 'fast', paused: false, drained: true }))).toBeNull();
    // Unpausing maintenance itself (to run the reconciliation) is ordinary drain-attested opening.
    expect(rule(maint({ dispatchPaused: true, dispatchPausedAt: '2026-09-28T14:00:00.000000Z' }), ask({ mode: 'maintenance', paused: false, drained: true }))).toBeNull();
  });
  test('initial activation needs a pre-midnight pause, drain, and 00:02–00:10 Pacific', () => {
    const legacy = (pausedAtMs: number | null) => control({ mode: 'legacy', strictSince: null, dispatchPaused: pausedAtMs !== null,
      dispatchPausedAt: pausedAtMs === null ? null : at(pausedAtMs) });
    const activate = ask({ mode: 'fast', paused: false, drained: true });
    const inWindow = at(MIDNIGHT + 3 * 60_000);
    expect(rule(legacy(MIDNIGHT - 36_000), activate, inWindow)).toBeNull();
    expect(planYouTubeStatusMode(legacy(MIDNIGHT - 36_000), inWindow, activate).planned!.strictSince).toBe('at commit (Pacific day)');
    expect(rule(legacy(MIDNIGHT - 35_000), activate, inWindow)).toBeNull();
    expect(rule(legacy(MIDNIGHT - 34_999), activate, inWindow)).toBe('activation-window');
    expect(rule(legacy(MIDNIGHT - 36_000), activate, at(MIDNIGHT + 119_999))).toBe('activation-window');
    expect(rule(legacy(MIDNIGHT - 36_000), activate, at(MIDNIGHT + 600_000))).toBeNull();
    expect(rule(legacy(MIDNIGHT - 36_000), activate, at(MIDNIGHT + 600_001))).toBe('activation-window');
    expect(rule(legacy(null), activate, inWindow)).toBe('pause-before-switch');
    expect(rule(legacy(MIDNIGHT - 36_000), { ...activate, drained: false }, inWindow)).toBe('drain-not-attested');
    // Before activation, the legacy pause (cutover step 3) is ordinary.
    expect(rule(legacy(null), ask({ mode: 'legacy', paused: true }), at(MIDNIGHT - 60_000))).toBeNull();
  });
});

describe('external-live-control arguments', () => {
  test('show, enable and disable', () => {
    expect(parseExternalLiveControlArgs([])).toEqual({ enabled: null, apply: false });
    expect(parseExternalLiveControlArgs(['--enable'])).toEqual({ enabled: true, apply: false });
    expect(parseExternalLiveControlArgs(['--disable', '--apply'])).toEqual({ enabled: false, apply: true });
  });
  test.each([[['--apply']], [['--enable', '--disable']], [['--enable', '--enable']], [['--on']], [['enable']]])('refuses %j', (args) => {
    expect(() => parseExternalLiveControlArgs(args)).toThrow(/external-live-control argument/);
  });
});

describe('end-and-hide-stream arguments', () => {
  const evidence = 'watch page: isLiveNow=false, isUnlisted=true, endTimestamp 08:47:04Z';
  test('a video alone inspects; a plan needs the provider end and the observation', () => {
    expect(parseEndAndHideStreamArgs(['--video-id', '0WpgGp7UpW8'])).toEqual({ videoId: '0WpgGp7UpW8', endAt: null, evidence: null, apply: false });
    expect(parseEndAndHideStreamArgs(['--video-id', '0WpgGp7UpW8', '--end-at', '2026-09-30T08:47:04Z', '--evidence', evidence, '--apply']))
      .toEqual({ videoId: '0WpgGp7UpW8', endAt: '2026-09-30T08:47:04.000000Z', evidence, apply: true });
  });
  test('an offset end is converted to UTC; fractions keep microseconds', () => {
    expect(parseEndAndHideStreamArgs(['--video-id', '0WpgGp7UpW8', '--end-at', '2026-09-30T01:47:04-07:00', '--evidence', evidence]).endAt).toBe('2026-09-30T08:47:04.000000Z');
    expect(parseEndAndHideStreamArgs(['--video-id', '0WpgGp7UpW8', '--end-at', '2026-09-30T08:47:04.1234Z', '--evidence', evidence]).endAt).toBe('2026-09-30T08:47:04.123400Z');
  });
  test.each([
    [[]], [['--video-id', 'short']], [['--video-id', '0WpgGp7UpW8!']], [['--stream-id', '00000000-0000-4000-8000-000000000001']],
    [['--video-id', '0WpgGp7UpW8', '--apply']], [['--video-id', '0WpgGp7UpW8', '--end-at', '2026-09-30T08:47:04Z']],
    [['--video-id', '0WpgGp7UpW8', '--evidence', evidence]],
    [['--video-id', '0WpgGp7UpW8', '--end-at', '2026-09-30T08:47:04', '--evidence', evidence]],
    [['--video-id', '0WpgGp7UpW8', '--end-at', '2026-02-30T08:47:04Z', '--evidence', evidence]],
    [['--video-id', '0WpgGp7UpW8', '--end-at', '2026-09-30T24:00:00Z', '--evidence', evidence]],
    [['--video-id', '0WpgGp7UpW8', '--end-at', '2026-09-30T08:47:04.1234567Z', '--evidence', evidence]],
    [['--video-id', '0WpgGp7UpW8', '--end-at', '2026-09-30T08:47:04Z', '--evidence', 'too short']],
    [['--video-id', '0WpgGp7UpW8', '--video-id', '0WpgGp7UpW8']],
  ])('refuses %j', (args) => {
    expect(() => parseEndAndHideStreamArgs(args)).toThrow(/end-and-hide-stream argument/);
  });
});

describe('end-and-hide-stream guards', () => {
  const NOW = '2026-09-30T12:10:00.000000Z', END = '2026-09-30T08:47:04.000000Z';
  const ghost = (over: Partial<GhostStream> = {}): GhostStream => ({
    streamId: '00000000-0000-4000-8000-000000000001', videoId: '0WpgGp7UpW8', channelId: '00000000-0000-4000-8000-000000000002',
    title: 'ghost', status: 'live', isHidden: false, hiddenReason: null, youtubeEvidence: 1, actualStartAt: '2026-09-30T06:00:00.000000Z',
    actualEndAt: null, concurrentViewers: 219, updatedAt: '2026-09-30T08:40:00.000000Z', ...over });
  test.each([
    [{}, END, null], [{ youtubeEvidence: 0 }, END, null], [{ status: 'scheduled' as const }, END, 'not-live'], [{ status: 'ended' as const }, END, 'not-live'],
    [{ isHidden: true }, END, 'hidden'], [{ youtubeEvidence: 2 }, END, 'end-evidence-recorded'], [{ actualStartAt: null }, END, 'no-start'],
    [{}, '2026-09-30T05:59:59.999999Z', 'end-before-start'], [{}, '2026-09-30T06:00:00.000000Z', null], [{}, NOW, null],
    [{}, '2026-09-30T12:10:00.000001Z', 'end-in-future'],
  ])('%j ending at %s → %s', (over, endAt, expected) => {
    expect(checkEndAndHide(ghost(over), NOW, endAt)?.rule ?? null).toBe(expected);
  });
  test('without an end only the row guards apply', () => {
    expect(checkEndAndHide(ghost(), NOW, null)).toBeNull();
    expect(checkEndAndHide(ghost({ isHidden: true }), NOW, null)?.rule).toBe('hidden');
  });
});

describe('collaborator-delete arguments', () => {
  const id = '00000000-0000-4000-8000-000000000301';
  const base = ['--collaborator-id', id, '--reason', 'duplicate holds the unique index', '--evidence', 'title and description read in full: no co-streamer'];
  test('reason and evidence always; approved-by only to apply', () => {
    expect(parseCollaboratorDeleteArgs(base)).toEqual({ collaboratorId: id, reason: 'duplicate holds the unique index',
      evidence: 'title and description read in full: no co-streamer', approvedBy: null, apply: false });
    expect(parseCollaboratorDeleteArgs([...base, '--apply', '--approved-by', 'stream-deletion-approver: description read'])).toMatchObject({
      approvedBy: 'stream-deletion-approver: description read', apply: true });
  });
  test.each([
    [base.slice(2)], [['--collaborator-id', 'ABCDEF00-0000-4000-8000-000000000301', ...base.slice(2)]], [['--collaborator-id', 'not-a-uuid', ...base.slice(2)]],
    [[...base.slice(0, 4)]], [['--collaborator-id', id, '--reason', 'too short', '--evidence', base[5]!]],
    [['--collaborator-id', id, '--reason', base[3]!, '--evidence', 'short']], [[...base, '--apply']], [[...base, '--apply', '--approved-by', 'x']],
    [[...base, '--approved-by', 'stream-deletion-approver: description read']], [[...base, '--reason', base[3]!]], [[...base, '--force']],
  ])('refuses %j', (args) => {
    expect(() => parseCollaboratorDeleteArgs(args)).toThrow(/collaborator-delete argument/);
  });
});
