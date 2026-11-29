// SQL expressions only; callers supply static, validated expressions. Shared by
// the native cup-start command (scripts/d1-migration/external-live-cup-start-schema.mjs).

/** `(at AT TIME ZONE 'Asia/Tokyo')::date`. Asia/Tokyo has had no daylight
 * saving time since 1951, so it is +9 hours exactly. The fraction is cut before
 * SQLite parses the instant: it truncates like ::date and cannot round into the
 * next second (or day). */
export const cupStartJstDay=clock=>`date(substr(${clock},1,19)||'Z','+9 hours')`;
