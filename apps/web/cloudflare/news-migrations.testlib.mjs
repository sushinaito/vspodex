import { readFileSync, readdirSync } from 'node:fs';

/**
 * Every news migration in order (or those up to and including `through`, e.g. '0004'), one
 * statement each, as wrangler would apply them.
 */
export function newsMigrations(through) {
  const dir = new URL('./migrations/news/', import.meta.url);
  return readdirSync(dir).filter((f) => f.endsWith('.sql') && (!through || f.slice(0, 4) <= through)).sort()
    .flatMap((f) => readFileSync(new URL(f, dir), 'utf8').replace(/^\s*--.*$/gm, '').split(/;\s*(?=CREATE|PRAGMA|ALTER|UPDATE|INSERT|DROP|$)/))
    .map((s) => s.trim().replace(/\n/g, ' ')).filter(Boolean);
}
