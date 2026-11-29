import { describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  HIDDEN_REASON_YOUTUBE_NOSHOW,
} from '@tsukimi/db';
import {
  HIDDEN_NOSHOW_RECHECK_MS,
  HIDDEN_NOSHOW_RESCUE_WINDOW_MS,
  staleScheduledSelector,
} from './reconcile-stale-scheduled';

const dialect = new PgDialect();

describe('staleScheduledSelector', () => {
  it('re-checks visible overdue rows and its own no-show hides, nothing else', () => {
    const rendered = dialect.sqlToQuery(staleScheduledSelector({ limit: 7 }));
    const text = rendered.sql.replace(/\s+/g, ' ');

    // Visible arm: the pre-0055 policy, unchanged.
    expect(text).toContain("s.status = 'scheduled'");
    expect(text).toContain('s.is_hidden = false AND s.updated_at < now()');
    // Hidden arm: only rows this module hid, on the slower cadence, inside the
    // rescue window — a moderator hide (NULL reason) or upstream_gone never
    // costs another lookup.
    expect(text).toContain('s.is_hidden = true AND s.hidden_reason = $');
    expect(text).toContain('s.scheduled_start_at > now() -');
    expect(rendered.params).toContain(HIDDEN_REASON_YOUTUBE_NOSHOW);
    expect(rendered.params).toContain(HIDDEN_NOSHOW_RECHECK_MS);
    expect(rendered.params).toContain(HIDDEN_NOSHOW_RESCUE_WINDOW_MS);
    expect(rendered.params).toContain(7);
  });

  it('spaces hidden re-checks a day apart for a month past the slot', () => {
    expect(HIDDEN_NOSHOW_RECHECK_MS).toBe(24 * 60 * 60 * 1000);
    expect(HIDDEN_NOSHOW_RESCUE_WINDOW_MS).toBe(30 * 24 * 60 * 60 * 1000);
  });
});
