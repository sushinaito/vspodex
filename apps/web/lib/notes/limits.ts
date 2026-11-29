export const NOTE_ALLOCATION_LOCK = 'note-storage-allocation-v1';
// 2,000 JS units admit at most 6,000 UTF-8 bytes. This allowance also covers
// tuple/index/page overhead; deletes never refund it before a physical sample.
export const NOTE_RESERVED_BYTES = 16_384;
export const NOTE_OPERATIONAL_RESERVE_BYTES = 2_000_000;
export type NoteAdmissionReason = 'busy' | 'missing' | 'scheduled' | 'account' | 'stream' | 'site' | 'capacity' | 'unavailable';

function setting(name: string, fallback: number, maximum: number): number {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new Error('Note storage configuration is unavailable. Please try again later.');
  }
  return value;
}

export function noteAdmissionLimits() {
  return {
    account: setting('NOTE_MAX_PER_ACCOUNT', 1_000, 5_000),
    site: setting('NOTE_MAX_SITE', 50_000, 100_000),
    databaseBytes: setting('NOTE_DATABASE_CEILING_BYTES', 460_000_000, 7_000_000_000),
    stream: 500,
  };
}
