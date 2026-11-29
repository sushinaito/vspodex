import type { AnyD1Database } from 'drizzle-orm/d1';
import { currentQueryAbortSignal } from '@tsukimi/db';
import { and, createD1Db, desc, encodeJsonb, eq, ne, releaseNote, withD1YouTubeCommit } from '@tsukimi/db/d1';
import { MAX_RELEASE_JSON_BYTES, TOO_LARGE } from './model';
import type { ReleaseNoteStore, ReleaseNoteWrite } from './store';

const utf8 = new TextEncoder();
const now = "(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')";
function identity(value: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)) throw Error('Invalid release identity');
  return value.toLowerCase();
}
function date(value: string): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value + 'T00:00:00Z'))
    || !new Date(value + 'T00:00:00Z').toISOString().startsWith(value)) throw Error('Invalid release date');
  return value;
}

/** Explicit native binding only. Each write is one atomic statement and is never replayed. */
export function createD1ReleaseNoteStore(binding: Pick<AnyD1Database, 'prepare' | 'batch'>): ReleaseNoteStore {
  createD1Db(binding as AnyD1Database);
  const run = <T>(work: () => Promise<T>) => withD1YouTubeCommit(5000, work, currentQueryAbortSignal());
  async function batch(statements: Parameters<typeof binding.batch>[0], limit: number, readOnly: boolean) {
    const rows = await binding.batch(statements);
    // Check each row separately: serializing the entire admin200 receipt would
    // create another potentially huge copy of D1's JSON-text results. Source
    // JSONB-valid control characters can still make the original response much
    // larger than ordinary app-written notes; activation needs a source-size
    // attestation or a separately verified projection/memory design.
    if (!Array.isArray(rows) || rows.length !== 1
      || rows.some(row => row?.success !== true || !Array.isArray(row.results) || row.results.length > limit
        || row.results.some(result => utf8.encode(JSON.stringify(result)).byteLength > (readOnly ? 512 * 1024 : 1024))
        || !Number.isSafeInteger(row.meta?.rows_read) || row.meta.rows_read < 0
        || !Number.isSafeInteger(row.meta?.rows_written) || row.meta.rows_written < 0
        || !Number.isSafeInteger(row.meta?.size_after) || row.meta.size_after < 0
        || (readOnly && row.meta.rows_written !== 0))) throw Error('Invalid or over-bound release-note receipt');
    return rows;
  }
  const readDb = (limit: number) => createD1Db({ prepare: binding.prepare.bind(binding), batch: ss => batch(ss, limit, true) } as AnyD1Database);
  return {
    async published() {
      const db = readDb(60);
      const [rows] = await run(() => db.batch([db.select({ releaseDate: releaseNote.releaseDate, items: releaseNote.items })
        .from(releaseNote).where(eq(releaseNote.status, 'published')).orderBy(desc(releaseNote.releaseDate)).limit(60)]));
      return rows;
    },
    async list() {
      const db = readDb(200);
      const [rows] = await run(() => db.batch([db.select({ id: releaseNote.id, releaseDate: releaseNote.releaseDate,
        status: releaseNote.status, items: releaseNote.items, updatedAt: releaseNote.updatedAt })
        .from(releaseNote).orderBy(desc(releaseNote.releaseDate)).limit(200)]));
      return rows;
    },
    async detail(id: string) {
      id = identity(id);
      const db = readDb(1);
      const [rows] = await run(() => db.batch([db.select({ id: releaseNote.id, releaseDate: releaseNote.releaseDate,
        status: releaseNote.status, items: releaseNote.items }).from(releaseNote).where(eq(releaseNote.id, id)).limit(1)]));
      return rows;
    },
    async clash(releaseDate: string, id?: string) {
      releaseDate = date(releaseDate); if (id) id = identity(id);
      const db = readDb(1);
      const [rows] = await run(() => db.batch([db.select({ id: releaseNote.id }).from(releaseNote)
        .where(id ? and(eq(releaseNote.releaseDate, releaseDate), ne(releaseNote.id, id)) : eq(releaseNote.releaseDate, releaseDate)).limit(1)]));
      return rows.length > 0;
    },
    async save(input: ReleaseNoteWrite) {
      const releaseDate = date(input.releaseDate), id = input.id === undefined ? undefined : identity(input.id);
      if (typeof input.publish !== 'boolean' || !Array.isArray(input.items)
        || utf8.encode(JSON.stringify(input.items)).byteLength > MAX_RELEASE_JSON_BYTES) throw Error('Invalid release-note write');
      const items = encodeJsonb(input.items), status = input.publish ? 'published' : 'draft';
      const statement = id
        ? binding.prepare(`UPDATE public__release_note SET release_date=?,items=?,status=?,updated_at=${now},published_at=${input.publish ? `coalesce(published_at,${now})` : 'NULL'} WHERE id=? RETURNING id`).bind(releaseDate, items, status, id)
        : binding.prepare(`INSERT INTO public__release_note(release_date,items,status,updated_at,published_at) VALUES(?,?,?,${now},${input.publish ? now : 'NULL'}) RETURNING id`).bind(releaseDate, items, status);
      const rows = await run(() => batch([statement], 1, false));
      const saved = rows[0]!.results[0] as { id?: unknown } | undefined;
      // A genuinely missing UPDATE has no writes. An empty result after a
      // reported write is an unknown acknowledgement, not a missing release.
      if (!saved && id && rows[0]!.meta.rows_written === 0) return undefined;
      if (!saved || typeof saved.id !== 'string' || identity(saved.id) !== saved.id || (id && saved.id !== id)) throw Error('Missing release-note write acknowledgement');
      return saved.id;
    },
    async delete(id: string) {
      const statement = binding.prepare('DELETE FROM public__release_note WHERE id=?').bind(identity(id));
      await run(() => batch([statement], 0, false));
    },
    constraintMessage(error: unknown, releaseDate: string): string | null {
      for (let e: unknown = error, depth = 0; e && typeof e === 'object' && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
        const message = (e as { message?: unknown }).message;
        if (typeof message !== 'string') continue;
        if (/^(?:D1_ERROR: )?UNIQUE constraint failed: public__release_note\.release_date(?:: SQLITE_CONSTRAINT(?: \(extended: SQLITE_CONSTRAINT_UNIQUE\))?)?$/.test(message)) return `A release for ${releaseDate} already exists.`;
        if (/^(?:D1_ERROR: )?release_note_items_size_check(?:: SQLITE_CONSTRAINT(?: \(extended: SQLITE_CONSTRAINT_TRIGGER\))?)?$/.test(message)) return TOO_LARGE;
      }
      return null;
    },
  };
}
