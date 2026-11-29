/**
 * Column selection for an `external_streamer`'s two platform slots.
 *
 * An external identity carries a primary slot (`platform`, `platform_handle`,
 * `platform_channel_id`, `channel_url`) and an optional secondary slot for the
 * same person's channel on the OTHER platform (`secondary_*`). An
 * `external_stream` temp page can therefore belong to either slot, and every
 * reader that turns a page into playback or a link must take the handle / id
 * / URL of the slot whose platform matches THAT page — a YouTube-primary
 * talent's Twitch page played by their YouTube handle is a dead player
 * (柊ツルギ: YouTube `HiiragiTsurugi`, Twitch `hiiragitsurugi`; Minase:
 * `minase9505` vs `minasedesu`). Three web queries used to read
 * `x.platform_handle` unconditionally; they all go through here now.
 */
import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';

export type ExternalSlotField = 'handle' | 'channel_id' | 'channel_url';

const PRIMARY_COLUMN: Record<ExternalSlotField, string> = {
  handle: 'platform_handle',
  channel_id: 'platform_channel_id',
  channel_url: 'channel_url',
};

const SECONDARY_COLUMN: Record<ExternalSlotField, string> = {
  handle: 'secondary_handle',
  channel_id: 'secondary_channel_id',
  channel_url: 'secondary_channel_url',
};

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * `field` of the slot on `alias` (an `external_streamer` table alias) whose
 * platform equals `platform` — a SQL expression such as `sql\`es.platform\``.
 * Falls back to the primary slot when the platform matches neither, which is
 * the pre-secondary behaviour for legacy rows.
 */
export function externalSlotSql(
  alias: string,
  platform: SQLWrapper,
  field: ExternalSlotField,
): SQL<string | null> {
  if (!IDENTIFIER.test(alias)) throw new Error(`externalSlotSql: bad alias ${alias}`);
  const secondary = sql.raw(`${alias}.${SECONDARY_COLUMN[field]}`);
  const primary = sql.raw(`${alias}.${PRIMARY_COLUMN[field]}`);
  // `::text`: callers pass the `platform` ENUM column of external_stream /
  // stream, while secondary_platform is plain text — Postgres has no
  // platform = text operator.
  return sql<string | null>`CASE WHEN ${platform}::text = ${sql.raw(alias)}.secondary_platform THEN ${secondary} ELSE ${primary} END`;
}
