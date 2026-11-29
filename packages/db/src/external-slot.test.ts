import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { externalSlotSql } from './external-slot';

const render = (q: ReturnType<typeof externalSlotSql>) => new PgDialect().sqlToQuery(q).sql.replace(/\s+/g, ' ');

describe('externalSlotSql', () => {
  it('picks the secondary column when the page platform is the secondary slot', () => {
    expect(render(externalSlotSql('x', sql`es.platform`, 'handle'))).toBe(
      'CASE WHEN es.platform::text = x.secondary_platform THEN x.secondary_handle ELSE x.platform_handle END',
    );
  });

  it('maps every field to its primary / secondary column pair', () => {
    expect(render(externalSlotSql('x', sql`p`, 'channel_id'))).toContain(
      'THEN x.secondary_channel_id ELSE x.platform_channel_id',
    );
    expect(render(externalSlotSql('x', sql`p`, 'channel_url'))).toContain(
      'THEN x.secondary_channel_url ELSE x.channel_url',
    );
  });

  it('refuses an alias that is not a plain identifier', () => {
    expect(() => externalSlotSql('x; DROP', sql`p`, 'handle')).toThrow();
  });
});
