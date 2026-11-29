import { describe, it, expect } from 'vitest';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  COLLAB_EVENT_MAX_CHANNELS,
  eventChannelCountSql,
  collabSizedEventSql,
  coParticipationEventSql,
  coBroadcastSql,
  effectiveStreamEndSql,
  CO_BROADCAST_WINDOW_SECONDS,
} from './collab-events';

const dialect = new PgDialect();
const render = (fragment: Parameters<PgDialect['sqlToQuery']>[0]) =>
  dialect.sqlToQuery(fragment);

describe('COLLAB_EVENT_MAX_CHANNELS', () => {
  it('is 6 — changing it re-classifies every existing event', () => {
    expect(COLLAB_EVENT_MAX_CHANNELS).toBe(6);
  });
});

describe('eventChannelCountSql', () => {
  it('counts distinct participant channels for the given event expression', () => {
    const { sql: text } = render(eventChannelCountSql(sql`ses_self.event_id`));
    expect(text).toContain('COUNT(DISTINCT s_sz.channel_id)');
    expect(text).toContain('ses_sz.event_id = ses_self.event_id');
  });

  it('does not filter members — the gate measures the whole event', () => {
    const { sql: text } = render(eventChannelCountSql(sql`e.id`));
    expect(text).not.toContain('is_hidden');
    expect(text).not.toContain('review_status');
    expect(text).not.toContain('status');
  });

  it('binds a parameterised event id rather than inlining it', () => {
    const { params } = render(eventChannelCountSql(sql`${'evt-1'}::uuid`));
    expect(params).toEqual(['evt-1']);
  });
});

describe('collabSizedEventSql / coParticipationEventSql', () => {
  it('gate a materialised count column with <= and > respectively', () => {
    expect(render(collabSizedEventSql(sql`esz.nch`)).sql).toBe('esz.nch <= $1');
    expect(render(coParticipationEventSql(sql`ev.total_channels`)).sql).toBe(
      'ev.total_channels > $1',
    );
  });

  it('carry the shared threshold as a bound parameter', () => {
    expect(render(collabSizedEventSql(sql`esz.nch`)).params).toEqual([
      COLLAB_EVENT_MAX_CHANNELS,
    ]);
    expect(render(coParticipationEventSql(sql`esz.nch`)).params).toEqual([
      COLLAB_EVENT_MAX_CHANNELS,
    ]);
  });

  it('compose with the count subquery for the inline (web) idiom', () => {
    const { sql: text } = render(
      collabSizedEventSql(eventChannelCountSql(sql`ses_self.event_id`)),
    );
    expect(text).toContain('COUNT(DISTINCT s_sz.channel_id)');
    expect(text).toMatch(/\)\s*<= \$1$/);
  });
});

describe('effectiveStreamEndSql', () => {
  it('prefers the real end time and falls back to start + the assumed length', () => {
    const { sql: text } = render(
      effectiveStreamEndSql(sql`s.actual_end_at`, sql`s.anchor_at`),
    );
    expect(text).toContain('COALESCE');
    expect(text).toContain('s.actual_end_at');
    expect(text).toContain("s.anchor_at + INTERVAL '6 hours'");
  });
});

describe('coBroadcastSql', () => {
  const rendered = () =>
    render(coBroadcastSql(sql`a.start_at`, sql`a.end_at`, sql`b.start_at`, sql`b.end_at`));

  it('requires the two broadcast windows to actually intersect', () => {
    // Both half-open comparisons must be present. Either one alone is
    // satisfiable by two broadcasts that never coexisted.
    const { sql: text } = rendered();
    expect(text).toContain('a.start_at < b.end_at');
    expect(text).toContain('b.start_at < a.end_at');
  });

  it('ALSO keeps the ±6h anchor window so it can only ever tighten', () => {
    // Overlap alone is marginally WIDER at the edges (a 12h marathon overlaps
    // a stream that began 9h later). Retaining the window guarantees this
    // predicate is a strict subset of the anchor-distance check it replaced,
    // so the change can only remove false pairs, never introduce new ones.
    const { sql: text, params } = rendered();
    expect(text).toContain('ABS(EXTRACT(EPOCH FROM (a.start_at - b.start_at)))');
    expect(params).toEqual([CO_BROADCAST_WINDOW_SECONDS]);
  });

  it('conjoins every clause — an OR would make the gate vacuous', () => {
    const { sql: text } = rendered();
    expect(text).not.toContain(' OR ');
    expect(text.match(/\bAND\b/g)).toHaveLength(2);
  });

  it('keeps the window at ±6h', () => {
    expect(CO_BROADCAST_WINDOW_SECONDS).toBe(6 * 3600);
  });
});
