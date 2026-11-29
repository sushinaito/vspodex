/** Native-only ownership; no external payload or credentials are persisted. */
export const notificationSchemaStatements = [{
  id: 'app-notification-claim',
  sql: `CREATE TABLE app_notification_claim (
    notification_id TEXT NOT NULL PRIMARY KEY REFERENCES public__notification_outbox(id) ON DELETE CASCADE,
    owner TEXT NOT NULL CHECK(length(owner)=36 AND owner NOT GLOB '*[^0-9a-f-]*'),
    expires_at TEXT NOT NULL CHECK(length(expires_at)=27)
  ) STRICT`,
}];
