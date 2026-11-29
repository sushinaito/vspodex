import { describe, expect, it } from 'vitest';
import { streamCollaboratorSourceSql } from './collab-provenance';

describe('streamCollaboratorSourceSql', () => {
  it('selects stamped rows directly', () => {
    expect(streamCollaboratorSourceSql('reverse_mention')).toContain(
      "sc.source = 'reverse_mention'",
    );
    expect(streamCollaboratorSourceSql('regex')).toContain("sc.source = 'regex'");
    expect(streamCollaboratorSourceSql('llm')).toBe("sc.source = 'llm'");
  });

  it('falls back to the legacy reverse-mention signature for unstamped rows', () => {
    const frag = streamCollaboratorSourceSql('reverse_mention');
    // Every clause of the historical signature, verbatim semantics.
    expect(frag).toContain('sc.source IS NULL');
    expect(frag).toContain('sc.external_streamer_id IS NULL');
    expect(frag).toContain('sc.matched_channel_id IS NOT NULL');
    expect(frag).toContain('sc.match_score IS NULL');
    expect(frag).toContain('sc.confidence = 1.0');
    expect(frag).toContain("sc.review_status = 'approved'");
    expect(frag).toContain('sc.raw_name = c.display_name');
  });

  it('falls back to the legacy regex signature (incl. the handle-shape gate) for unstamped rows', () => {
    const frag = streamCollaboratorSourceSql('regex');
    expect(frag).toContain('sc.source IS NULL');
    expect(frag).toContain('sc.match_score IS NULL');
    expect(frag).toContain('sc.confidence = 1.0');
  });

  // The clauses below are row STATE an admin mutates after the write, so they
  // must gate stamped rows too — a `toContain` alone passes even when they sit
  // inside the `sc.source IS NULL` arm that a stamped row short-circuits past.
  // Position is the cheap structural proxy: a guard that appears BEFORE the
  // first `sc.source =` is outside the disjunction.
  it('applies the admin-mutable state guards outside the source disjunction', () => {
    const rm = streamCollaboratorSourceSql('reverse_mention');
    const rmStamped = rm.indexOf("sc.source = 'reverse_mention'");
    expect(rm.indexOf("sc.review_status = 'approved'")).toBeGreaterThanOrEqual(0);
    expect(rm.indexOf("sc.review_status = 'approved'")).toBeLessThan(rmStamped);
    expect(rm.indexOf('sc.raw_name = c.display_name')).toBeLessThan(rmStamped);

    const rx = streamCollaboratorSourceSql('regex');
    const rxStamped = rx.indexOf("sc.source = 'regex'");
    expect(rx.indexOf('sc.external_streamer_id IS NOT NULL')).toBeGreaterThanOrEqual(0);
    expect(rx.indexOf('sc.external_streamer_id IS NOT NULL')).toBeLessThan(rxStamped);
    expect(
      rx.indexOf("sc.raw_name ~ '^(UC[A-Za-z0-9_-]{20,24}|[A-Za-z0-9._-]{3,30})$'"),
    ).toBeLessThan(rxStamped);
  });
});
