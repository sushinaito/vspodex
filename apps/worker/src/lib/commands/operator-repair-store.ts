/**
 * Store contract for the four operator repairs that used to be ad-hoc SQL
 * against production PostgreSQL (Supabase MCP, the local ops loop, the
 * stream-deletion approver): `youtube-status-mode`, `external-live-control`,
 * `end-and-hide-stream` and `collaborator-delete`. Each has a PostgreSQL store
 * (default) and a native D1 store with the same methods; the CLI decides and
 * prints, the stores only read or perform one atomic change.
 *
 * Both backends decode through the helpers below, so equal state yields equal
 * values: timestamps are canonical UTC microsecond text, booleans and integers
 * are JavaScript values. A receipt that does not decode is never acted on.
 */
export type RepairStorage = 'postgres' | 'd1';

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const YOUTUBE_VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const STAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/;
const DAY = /^\d{4}-\d\d-\d\d$/;

const invalid = (what: string): never => { throw new Error(`Invalid ${what} receipt; outcome unknown, do not retry`); };
export const text = (value: unknown, what: string): string => typeof value === 'string' ? value : invalid(what);
export const optionalText = (value: unknown, what: string): string | null => value === null ? null : text(value, what);
export const uuidValue = (value: unknown, what: string): string => typeof value === 'string' && UUID.test(value) ? value : invalid(what);
export const optionalUuid = (value: unknown, what: string): string | null => value === null ? null : uuidValue(value, what);
export const stamp = (value: unknown, what: string): string => typeof value === 'string' && STAMP.test(value) ? value : invalid(what);
export const optionalStamp = (value: unknown, what: string): string | null => value === null ? null : stamp(value, what);
export const day = (value: unknown, what: string): string => typeof value === 'string' && DAY.test(value) ? value : invalid(what);
/** PostgreSQL booleans arrive as booleans, D1 booleans as 0/1. */
export const flag = (value: unknown, what: string): boolean =>
  value === true || value === 1 ? true : value === false || value === 0 ? false : invalid(what);
/** PostgreSQL bigint arrives as text, D1 integers as numbers. */
export const integer = (value: unknown, what: string): number => {
  const n = typeof value === 'string' && /^-?(0|[1-9]\d{0,15})$/.test(value) ? Number(value) : value;
  return typeof n === 'number' && Number.isSafeInteger(n) ? n : invalid(what);
};
export const optionalInteger = (value: unknown, what: string): number | null => value === null ? null : integer(value, what);

/** Operator text: trimmed length bounds, no control characters. */
export function operatorText(value: string | undefined, name: string, min: number, max = 500): string {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value) || [...value.trim()].length < min || [...value].length > max) {
    throw new Error(`${name} must be ${min}–${max} characters of plain text`);
  }
  return value;
}

/**
 * An explicit UTC instant (`Z` or a numeric offset, at most microseconds) as
 * canonical text `YYYY-MM-DDTHH:MM:SS.ffffffZ`. Calendar overflow (Feb 30,
 * hour 24) and years outside 2000–9998 are refused rather than rolled over.
 */
export function canonicalInstant(value: string | undefined, name: string): string {
  const m = typeof value === 'string' ? /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d{1,6}))?(Z|([+-])(\d\d):(\d\d))$/.exec(value) : null;
  if (m) {
    const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number];
    const local = Date.UTC(y, mo - 1, d, h, mi, s), check = new Date(local);
    const offset = m[8] === 'Z' ? 0 : (m[9] === '-' ? -1 : 1) * (Number(m[10]) * 60 + Number(m[11])) * 60_000;
    if (check.getUTCFullYear() === y && check.getUTCMonth() === mo - 1 && check.getUTCDate() === d && check.getUTCHours() === h
      && check.getUTCMinutes() === mi && check.getUTCSeconds() === s && Number(m[11] ?? 0) < 60 && Math.abs(offset) <= 14 * 3_600_000) {
      const utc = new Date(local - offset);
      if (utc.getUTCFullYear() >= 2000 && utc.getUTCFullYear() <= 9998) {
        return utc.toISOString().slice(0, 19) + '.' + (m[7] ?? '').padEnd(6, '0') + 'Z';
      }
    }
  }
  throw new Error(`${name} must be an ISO 8601 instant with Z or an offset, e.g. 2026-09-30T08:47:04Z`);
}

// ---------------------------------------------------------------- youtube-status-mode
export const YOUTUBE_STATUS_MODES = ['legacy', 'fast', 'fallback', 'maintenance'] as const;
export type YouTubeStatusModeName = typeof YOUTUBE_STATUS_MODES[number];
/** public.youtube_status_control (migration 0097), one row. */
export interface YouTubeStatusControl {
  mode: YouTubeStatusModeName;
  generation: number;
  enteredAt: string;
  dispatchPaused: boolean;
  dispatchPausedAt: string | null;
  strictSince: string | null;
  reconciledGeneration: number | null;
  reconciledAt: string | null;
}
export interface YouTubeStatusModeTransition {
  generation: number;
  mode: YouTubeStatusModeName;
  paused: boolean;
  drained: boolean;
}
export interface YouTubeStatusModeStore {
  youtubeStatusModeStorage: RepairStorage;
  /** The control row (null when absent) and the database clock of the same read. */
  inspect(signal?: AbortSignal): Promise<{ control: YouTubeStatusControl | null; databaseNow: string }>;
  /** One generation compare-and-swap through the database's own mode barrier; returns the new generation. */
  apply(transition: YouTubeStatusModeTransition, signal?: AbortSignal): Promise<number>;
}
export function decodeYouTubeStatusControl(row: Record<string, unknown>): YouTubeStatusControl | null {
  if (row.mode === null) return null;
  const mode = text(row.mode, 'YouTube status control');
  if (!(YOUTUBE_STATUS_MODES as readonly string[]).includes(mode)) invalid('YouTube status control');
  return {
    mode: mode as YouTubeStatusModeName,
    generation: integer(row.generation, 'YouTube status control'),
    enteredAt: stamp(row.entered_at, 'YouTube status control'),
    dispatchPaused: flag(row.dispatch_paused, 'YouTube status control'),
    dispatchPausedAt: optionalStamp(row.dispatch_paused_at, 'YouTube status control'),
    strictSince: row.strict_since === null ? null : day(row.strict_since, 'YouTube status control'),
    reconciledGeneration: optionalInteger(row.reconciled_generation, 'YouTube status control'),
    reconciledAt: optionalStamp(row.reconciled_at, 'YouTube status control'),
  };
}

// ---------------------------------------------------------------- external-live-control
/** public.external_live_control (migration 0080), one row. */
export interface ExternalLiveControl { enabled: boolean; twitchDay: string; twitchRequests: number }
export interface ExternalLiveControlStore {
  externalLiveControlStorage: RepairStorage;
  inspect(signal?: AbortSignal): Promise<ExternalLiveControl | null>;
  /** Sets `enabled` only where it differs; the row after the change, or null when nothing changed. */
  set(enabled: boolean, signal?: AbortSignal): Promise<ExternalLiveControl | null>;
}
export function decodeExternalLiveControl(row: Record<string, unknown>): ExternalLiveControl {
  return {
    enabled: flag(row.enabled, 'external live control'),
    twitchDay: day(row.twitch_day, 'external live control'),
    twitchRequests: integer(row.twitch_requests, 'external live control'),
  };
}

// ---------------------------------------------------------------- end-and-hide-stream
/** The YouTube stream row fields the ghost-live repair reads and writes. */
export interface GhostStream {
  streamId: string;
  videoId: string;
  channelId: string;
  title: string;
  status: 'scheduled' | 'live' | 'ended';
  isHidden: boolean;
  hiddenReason: string | null;
  youtubeEvidence: number;
  actualStartAt: string | null;
  actualEndAt: string | null;
  concurrentViewers: number | null;
  updatedAt: string;
}
export interface EndAndHideTarget { streamId: string; videoId: string; endAt: string }
export interface EndAndHideStore {
  endAndHideStorage: RepairStorage;
  inspect(videoId: string, signal?: AbortSignal): Promise<{ stream: GhostStream | null; databaseNow: string }>;
  /**
   * One atomic change, every guard re-checked inside it: the row ends at
   * `endAt` with provider-end evidence, loses its viewer count, is hidden as
   * upstream_gone and gains one live→ended history row. Null when the row no
   * longer qualifies (nothing written).
   */
  apply(target: EndAndHideTarget, signal?: AbortSignal): Promise<{ stream: GhostStream; historyRows: number } | null>;
}
export function decodeGhostStream(row: Record<string, unknown>): GhostStream | null {
  if (row.stream_id === null) return null;
  const status = text(row.status, 'stream');
  if (!['scheduled', 'live', 'ended'].includes(status)) invalid('stream');
  const evidence = integer(row.youtube_evidence, 'stream'), viewers = optionalInteger(row.concurrent_viewers, 'stream');
  const videoId = text(row.video_id, 'stream');
  if (evidence < 0 || evidence > 2 || !YOUTUBE_VIDEO_ID.test(videoId)) invalid('stream');
  return {
    streamId: uuidValue(row.stream_id, 'stream'), videoId, channelId: uuidValue(row.channel_id, 'stream'),
    title: text(row.title, 'stream'), status: status as GhostStream['status'],
    isHidden: flag(row.is_hidden, 'stream'), hiddenReason: optionalText(row.hidden_reason, 'stream'), youtubeEvidence: evidence,
    actualStartAt: optionalStamp(row.actual_start_at, 'stream'), actualEndAt: optionalStamp(row.actual_end_at, 'stream'),
    concurrentViewers: viewers, updatedAt: stamp(row.updated_at, 'stream'),
  };
}

// ---------------------------------------------------------------- collaborator-delete
/** One stream_collaborator row with the stream and channel it chips onto. */
export interface CollaboratorChip {
  collaboratorId: string;
  streamId: string;
  rawName: string;
  reviewStatus: 'pending' | 'approved' | 'rejected';
  source: string | null;
  matchedChannelId: string | null;
  externalStreamerId: string | null;
  platform: string;
  videoId: string;
  title: string;
  channel: string;
}
export interface CollaboratorIdentity { collaboratorId: string; streamId: string; rawName: string }
export interface CollaboratorDeleteStore {
  collaboratorDeleteStorage: RepairStorage;
  /** The row joined to its stream and channel, as the approver's delete.mjs resolved it; null when absent. */
  inspect(collaboratorId: string, signal?: AbortSignal): Promise<CollaboratorChip | null>;
  /** Deletes exactly that row while it still has the inspected stream and name; null when nothing was deleted. */
  remove(identity: CollaboratorIdentity, signal?: AbortSignal): Promise<Omit<CollaboratorChip, 'platform' | 'videoId' | 'title' | 'channel'> | null>;
}
export function decodeCollaborator(row: Record<string, unknown>): Omit<CollaboratorChip, 'platform' | 'videoId' | 'title' | 'channel'> {
  const reviewStatus = text(row.review_status, 'collaborator');
  if (!['pending', 'approved', 'rejected'].includes(reviewStatus)) invalid('collaborator');
  return {
    collaboratorId: uuidValue(row.collaborator_id, 'collaborator'), streamId: uuidValue(row.stream_id, 'collaborator'),
    rawName: text(row.raw_name, 'collaborator'), reviewStatus: reviewStatus as CollaboratorChip['reviewStatus'],
    source: optionalText(row.source, 'collaborator'), matchedChannelId: optionalUuid(row.matched_channel_id, 'collaborator'),
    externalStreamerId: optionalUuid(row.external_streamer_id, 'collaborator'),
  };
}
export function decodeCollaboratorChip(row: Record<string, unknown>): CollaboratorChip {
  return { ...decodeCollaborator(row), platform: text(row.platform, 'collaborator'), videoId: text(row.video_id, 'collaborator'),
    title: text(row.title, 'collaborator'), channel: text(row.channel, 'collaborator') };
}

// ---------------------------------------------------------------- native runtime
export interface OperatorRepairStores {
  youtubeStatusMode: YouTubeStatusModeStore;
  externalLiveControl: ExternalLiveControlStore;
  endAndHide: EndAndHideStore;
  collaboratorDelete: CollaboratorDeleteStore;
}
const shapes: Array<[keyof OperatorRepairStores, string, string[]]> = [
  ['youtubeStatusMode', 'youtubeStatusModeStorage', ['inspect', 'apply']],
  ['externalLiveControl', 'externalLiveControlStorage', ['inspect', 'set']],
  ['endAndHide', 'endAndHideStorage', ['inspect', 'apply']],
  ['collaboratorDelete', 'collaboratorDeleteStorage', ['inspect', 'remove']],
];
export function assertOperatorRepairStore<K extends keyof OperatorRepairStores>(name: K, store: unknown): asserts store is OperatorRepairStores[K] {
  const [, tag, methods] = shapes.find(([key]) => key === name)!;
  const value = store as Record<string, unknown> | undefined;
  if (!value || (value[tag] !== 'postgres' && value[tag] !== 'd1') || methods.some(m => typeof value[m] !== 'function')) {
    throw new Error(`A complete ${name} store is required`);
  }
}
/** The native runtime must carry all four as D1 stores, or an operator repair could reach PostgreSQL. */
export function assertNativeOperatorRepairStores(commands: Partial<OperatorRepairStores> | undefined): void {
  for (const [name, tag] of shapes) {
    assertOperatorRepairStore(name, commands?.[name]);
    if ((commands![name] as unknown as Record<string, unknown>)[tag] !== 'd1') throw new Error(`A complete ${name} store is required`);
  }
}
