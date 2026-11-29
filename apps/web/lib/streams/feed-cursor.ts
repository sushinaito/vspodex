import { isUuid } from '@/lib/utils';

export interface FeedCursor {
  /** Keep fractional seconds as text; Date would truncate PostgreSQL precision. */
  at: string;
  /** Absent only for legacy timestamp-only URLs. */
  id?: string;
}

function preciseTimestamp(raw: string): string | undefined {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d{1,6})?(Z|[+-]\d{2}(?::?\d{2})?)$/.exec(raw);
  if (!m || Number(m[1]!.slice(0, 4)) < 1) return undefined;
  const local = `${m[1]}T${m[2]}`;
  const localMs = Date.parse(`${local}Z`);
  // Date.parse normalizes e.g. February 30; PostgreSQL rejects it. Reject here.
  if (!Number.isFinite(localMs) || new Date(localMs).toISOString().slice(0, 19) !== local) return undefined;
  let offset = m[4]!;
  if (offset !== 'Z') {
    const digits = offset.slice(1).replace(':', '');
    if (Number(digits.slice(0, 2)) > 14 || Number(digits.slice(2) || '0') > 59) return undefined;
    offset = `${offset[0]}${digits.slice(0, 2)}:${digits.slice(2) || '00'}`;
  }
  const at = `${local}${m[3] ?? ''}${offset}`;
  return Number.isFinite(Date.parse(at)) ? at : undefined;
}

export function readFeedCursor(raw: string | string[] | undefined): FeedCursor | undefined {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value || value.length > 128) return undefined;
  const separator = value.indexOf('|');
  if (separator < 0) {
    // Keep old shared cursor links usable; new links always carry a UUID.
    const time = Date.parse(value);
    if (!Number.isFinite(time)) return undefined;
    const at = new Date(time).toISOString();
    return preciseTimestamp(at) ? { at } : undefined;
  }
  const at = preciseTimestamp(value.slice(0, separator));
  const id = value.slice(separator + 1);
  return at && isUuid(id) ? { at, id } : undefined;
}

export function writeFeedCursor(timestamp: string | Date, id: string): string {
  const at = preciseTimestamp(timestamp instanceof Date ? timestamp.toISOString() : timestamp);
  if (!at || !isUuid(id)) throw new Error('Invalid feed cursor');
  return `${at}|${id}`;
}
