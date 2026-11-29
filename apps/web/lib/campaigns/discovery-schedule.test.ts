// The proactive discovery schedule lives twice: in the campaign config (the
// POV view's fast-read period) and in migration 0118 (the worker's opener
// and the listed accounts). These guard the two against drifting apart.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CR_CUP_APEX_11, campaignPlayers } from './cr-cup-apex-11';
import { POV_LIVE_IDENTITIES } from './pov-live-identities';

const SQL = readFileSync(fileURLToPath(new URL('../../../../packages/db/migrations/0118_external_live_cup_schedule.sql', import.meta.url)), 'utf8');
const statement = (table: string) => {
  const match = SQL.match(new RegExp(`INSERT INTO public\\.${table}[\\s\\S]*?;`));
  if (!match) throw new Error(`no INSERT INTO ${table}`);
  return match[0];
};
const jstDate = (iso: string) => new Date(new Date(iso).getTime() + 9 * 3600_000).toISOString().slice(0, 10);

describe('discovery schedule parity', () => {
  it('the migration’s schedule rows are the campaign’s discovery windows, keyed by their JST day', () => {
    const rows = [...statement('external_live_cup_schedule').matchAll(/\('(\d{4}-\d\d-\d\d)','([^']+)','([^']+)'\)/g)]
      .map(([, day, opens, closes]) => ({ day, opensAt: new Date(opens!.replace(' ', 'T')).toISOString(), closesAt: new Date(closes!.replace(' ', 'T')).toISOString() }));
    expect(rows.map((r) => ({ opensAt: r.opensAt, closesAt: r.closesAt })))
      .toEqual(CR_CUP_APEX_11.discoveryWindows.map((w) => ({ opensAt: new Date(w.opensAt).toISOString(), closesAt: new Date(w.closesAt).toISOString() })));
    for (const r of rows) expect(r.day).toBe(jstDate(r.opensAt));
  });

  it('the windows open before their events and last at most 45 minutes', () => {
    for (const w of CR_CUP_APEX_11.discoveryWindows) {
      const length = (new Date(w.closesAt).getTime() - new Date(w.opensAt).getTime()) / 60_000;
      expect(length).toBeGreaterThan(0);
      expect(length).toBeLessThanOrEqual(45);
    }
    // The final's window brackets the main event start (17:00 JST).
    const final = CR_CUP_APEX_11.discoveryWindows.at(-1)!;
    expect(new Date(final.opensAt).getTime()).toBeLessThan(new Date(CR_CUP_APEX_11.mainEventAt).getTime());
    expect(new Date(final.closesAt).getTime()).toBeGreaterThan(new Date(CR_CUP_APEX_11.mainEventAt).getTime());
  });

  it('the migration lists exactly the non-VSPO YouTube POVs with approved bindings (25)', () => {
    const derived = campaignPlayers()
      .filter((p) => !p.vspoSlug && p.pov === 'youtube' && p.youtubeChannelId && POV_LIVE_IDENTITIES[p.youtubeChannelId])
      .map((p) => POV_LIVE_IDENTITIES[p.youtubeChannelId!]!);
    expect(derived).toHaveLength(25);
    const listed = [...statement('external_live_cup_account').matchAll(/'([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})'/g)].map((m) => m[1]!);
    expect(new Set(listed).size).toBe(listed.length);
    expect([...listed].sort()).toEqual([...derived].sort());
  });

  it('the migration creates nothing with DROP and keeps its transaction and timeouts', () => {
    expect(SQL).not.toMatch(/\bDROP\b/i);
    expect(SQL).toMatch(/^BEGIN;$/m);
    expect(SQL).toMatch(/^COMMIT;$/m);
    expect(SQL).toContain("SET LOCAL lock_timeout='1s';");
    expect(SQL).toContain("SET LOCAL statement_timeout='10s';");
  });
});
