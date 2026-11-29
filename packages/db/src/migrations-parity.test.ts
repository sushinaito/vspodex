/**
 * Schema ↔ migrations parity guard.
 *
 * Migrations on this project are hand-authored SQL applied by hand (see
 * docs/runbook-migrations.md), and drizzle's journal stopped tracking them in
 * 2026-05. Nothing else notices when a table is added to `schema.ts` without a
 * migration file (it happened: `subtitle_job_status`), or when a migration
 * creates a table the schema never learned about (`stream_classify_block`,
 * `llm_model_exhaustion`). This test is that check — a pure text comparison,
 * no database.
 *
 * Tables a later migration DROPs are ignored in both directions.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..');
const MIGRATIONS_DIR = join(ROOT, 'migrations');

function migrationsSql(): string {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((f) => readFileSync(join(MIGRATIONS_DIR, f), 'utf8'))
    .join('\n');
}

function stripSqlComments(sql: string): string {
  return sql.replace(/--[^\n]*/g, '');
}

function schemaTables(): Set<string> {
  const src = readFileSync(join(ROOT, 'src', 'schema.ts'), 'utf8');
  return new Set(Array.from(src.matchAll(/pgTable\(\s*'([a-z0-9_]+)'/g), (m) => m[1]!));
}

function migrationTables(): { created: Set<string>; dropped: Set<string> } {
  const sql = stripSqlComments(migrationsSql());
  const created = new Set(
    Array.from(
      sql.matchAll(/CREATE TABLE(?: IF NOT EXISTS)?\s+"?([a-z0-9_]+)"?(?:\."?([a-z0-9_]+)"?)?/gi),
    ).filter((m) => !m[2] || m[1]!.toLowerCase() === 'public').map((m) => (m[2] ?? m[1])!.toLowerCase()),
  );
  const dropped = new Set(
    Array.from(
      sql.matchAll(/DROP TABLE(?: IF EXISTS)?\s+"?([a-z0-9_]+)"?(?:\."?([a-z0-9_]+)"?)?/gi),
    ).filter((m) => !m[2] || m[1]!.toLowerCase() === 'public').map((m) => (m[2] ?? m[1])!.toLowerCase()),
  );
  return { created, dropped };
}

describe('schema.ts ↔ migrations parity', () => {
  const schema = schemaTables();
  const { created, dropped } = migrationTables();

  it('finds a plausible number of tables on both sides', () => {
    expect(schema.size).toBeGreaterThan(30);
    expect(created.size).toBeGreaterThan(30);
  });

  it('every table in schema.ts is created by a migration', () => {
    const missing = [...schema].filter((t) => !created.has(t) && !dropped.has(t));
    expect(missing, `tables in schema.ts with no CREATE TABLE in packages/db/migrations: ${missing.join(', ')}`).toEqual([]);
  });

  it('every table a migration creates (and never drops) is declared in schema.ts', () => {
    const missing = [...created].filter((t) => !dropped.has(t) && !schema.has(t));
    expect(missing, `tables created by migrations but absent from schema.ts: ${missing.join(', ')}`).toEqual([]);
  });
});
