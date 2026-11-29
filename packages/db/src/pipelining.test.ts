/**
 * Both conditional exports must contain the transaction/pipeline patch.
 * The real PostgreSQL proxy lane verifies behavior; this installed-artifact
 * guard additionally catches patch drift in the other conditional export.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// --- Installed driver ---------------------------------------------------------

function driverRoot(): string {
  const entry = createRequire(import.meta.url).resolve('postgres');
  return path.resolve(path.dirname(entry), '..', '..');
}

describe('installed postgres.js patch', () => {
  it.each(['src/connection.js', 'cjs/src/connection.js'])(
    'evaluates onexecute before the max_pipeline gate in %s',
    (file) => {
      const source = readFileSync(path.join(driverRoot(), file), 'utf8');
      // The two terms must be adjacent code lines in this order (comments between
      // them are fine, a comment merely containing the text is not).
      expect(source).toMatch(
        /&& \(!q\.options\.onexecute \|\| q\.options\.onexecute\(connection\)\)\s*\n(?:\s*\/\/[^\n]*\n)*\s*&& sent\.length < max_pipeline/,
      );
      // The error path must honour the same gate (stock returns true there).
      expect(source).toMatch(/errored\(error\)\s*\n(?:\s*\/\/[^\n]*\n)*\s*return sent\.length < max_pipeline/);
    },
  );

});
