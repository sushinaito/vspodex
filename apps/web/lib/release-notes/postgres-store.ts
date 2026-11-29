import { and, desc, eq, getDb, ne, releaseNote, sql, type DB } from '@tsukimi/db';
import { TOO_LARGE } from './model';
import type { ReleaseNoteWrite } from './store';

/** Original PostgreSQL queries; caller retains validation, authorization and caching. */
export function createPostgresReleaseNoteStore(db: DB = getDb()) {
  return {
    async published() {
      return db.select({ releaseDate: releaseNote.releaseDate, items: releaseNote.items })
        .from(releaseNote).where(eq(releaseNote.status, 'published'))
        .orderBy(desc(releaseNote.releaseDate)).limit(60);
    },
    async list() {
      return db.select({ id: releaseNote.id, releaseDate: releaseNote.releaseDate, status: releaseNote.status,
        items: releaseNote.items, updatedAt: releaseNote.updatedAt })
        .from(releaseNote).orderBy(desc(releaseNote.releaseDate)).limit(200);
    },
    async detail(id: string) {
      return db.select({ id: releaseNote.id, releaseDate: releaseNote.releaseDate, status: releaseNote.status, items: releaseNote.items })
        .from(releaseNote).where(eq(releaseNote.id, id)).limit(1);
    },
    async clash(releaseDate: string, id?: string) {
      const rows = await db.select({ id: releaseNote.id }).from(releaseNote)
        .where(id ? and(eq(releaseNote.releaseDate, releaseDate), ne(releaseNote.id, id)) : eq(releaseNote.releaseDate, releaseDate))
        .limit(1);
      return rows.length > 0;
    },
    async save(input: ReleaseNoteWrite) {
      const values = { releaseDate: input.releaseDate, items: input.items,
        status: input.publish ? 'published' : 'draft', updatedAt: sql`now()` };
      if (input.id) {
        const rows = await db.update(releaseNote).set({ ...values,
          publishedAt: input.publish ? sql`coalesce(${releaseNote.publishedAt}, now())` : sql`null` })
          .where(eq(releaseNote.id, input.id)).returning({ id: releaseNote.id });
        return rows[0]?.id;
      }
      const rows = await db.insert(releaseNote).values({ ...values, publishedAt: input.publish ? sql`now()` : null })
        .returning({ id: releaseNote.id });
      return rows[0]!.id;
    },
    async delete(id: string) {
      await db.delete(releaseNote).where(eq(releaseNote.id, id));
    },
    constraintMessage(error: unknown, releaseDate: string): string | null {
      // postgres.js exposes these fields directly; Drizzle can wrap the cause.
      for (let e: unknown = error, depth = 0; e && typeof e === 'object' && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
        const { code, constraint_name } = e as { code?: unknown; constraint_name?: unknown };
        if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
          if (code === '23505' && constraint_name === 'release_note_release_date_key') return `A release for ${releaseDate} already exists.`;
          if (code === '23514' && constraint_name === 'release_note_items_size_check') return TOO_LARGE;
          return null;
        }
      }
      return null;
    },
  };
}
