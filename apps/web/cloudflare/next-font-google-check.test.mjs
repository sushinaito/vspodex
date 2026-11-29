import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Google Fonts sometimes answers with extensionless `/l/font?kit=…&skey=…`
 * URLs (vercel/next.js#99114). Turbopack before Next 16.4 then failed every
 * cold `next build` on `next/font/google`; a warm `.next/cache` hid it. Hosted
 * checks cannot ask Google for that shape, so this builds an offline fixture
 * with both URL shapes (see next-font-google-check.mjs). It fails on Next
 * 16.3.3 and must pass on the installed Next.
 */
describe('next/font/google with every Google Fonts URL shape', () => {
  it('builds the usual and the extensionless stylesheet with Turbopack', () => {
    const script = fileURLToPath(new URL('./next-font-google-check.mjs', import.meta.url));
    // The check's own deadline is 240 s for both builds. This leaves 60 s
    // after it; SIGTERM then makes the check kill its build and clean up.
    const result = spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 300_000, killSignal: 'SIGTERM' });
    const output = `${result.stdout}${result.stderr}`;
    expect(result.status, output).toBe(0);
    expect(output).toMatch(/^PASS control /m);
    expect(output).toMatch(/^PASS extensionless /m);
  }, 320_000);
});
