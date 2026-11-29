// Native-only chat storage state. PostgreSQL has no counterpart and its
// behaviour is unchanged.
//
// A native chat flush whose commit outcome is unknown may have committed, so
// the stream's chat_ingest_state is evidence an operator has to reconcile. One
// atomic batch records a quarantine row and finishes the state row in error.
// While any quarantine row exists for a stream, every automatic native
// selection (continuous pool, freechat sweep, archived backfill) excludes it
// and session activation refuses it, so nothing resets its counters, including
// after a daemon restart.
//
// Each unknown outcome is one quarantine, keyed by its own quarantine_id: the
// worker chooses it once and every retry of that record reuses it. A stream can
// have several open quarantines (overlapping sessions in separate processes,
// such as the daemon and a manual backfill-chat, can each produce one); a
// record never replaces or absorbs another. Only a release by quarantine ID
// deletes one, and only that one: the daemon's automatic release, or
// `tsukimi-worker chat-quarantine --stream-id <uuid> --release --quarantine-id <uuid>`
// (docs/runbook-d1-chat-quarantine.md). So neither a retried release nor the
// release of one quarantine can clear another outcome. No insert bound applies:
// activation refuses a stream with any open row, so each further row needs a
// session that was already running before the stream was blocked, and the
// operator report reads a bounded page with the total count.
//
// The same release batch leaves app_chat_quarantine_release, a permanent
// marker for that quarantine_id. A record attempt of a released quarantine that
// reaches D1 late (an abandoned retry still in transit) inserts nothing and
// leaves the session state alone. Nothing prunes the markers: a stream looping
// at the capped delay adds about 48 a day, and the automatic release's cap check
// reads a stream's markers (no time index). Both tables cascade with their stream.
export const chatSchemaStatements=[
 {id:'chat-quarantine',sql:"CREATE TABLE app_chat_quarantine(quarantine_id TEXT PRIMARY KEY NOT NULL CHECK(length(quarantine_id)=36),stream_id TEXT NOT NULL REFERENCES public__stream(id) ON DELETE CASCADE ON UPDATE CASCADE,reason TEXT NOT NULL CHECK(length(reason) BETWEEN 1 AND 500),quarantined_at TEXT NOT NULL CHECK(length(quarantined_at)=27)) STRICT"},
 // Selection and activation probe by stream; the report pages it oldest first.
 {id:'chat-quarantine-stream',sql:'CREATE INDEX app_chat_quarantine_stream ON app_chat_quarantine(stream_id,quarantined_at,quarantine_id)'},
 {id:'chat-quarantine-release',sql:"CREATE TABLE app_chat_quarantine_release(stream_id TEXT NOT NULL REFERENCES public__stream(id) ON DELETE CASCADE ON UPDATE CASCADE,quarantine_id TEXT NOT NULL CHECK(length(quarantine_id)=36),reason TEXT NOT NULL CHECK(length(reason) BETWEEN 1 AND 500),quarantined_at TEXT NOT NULL CHECK(length(quarantined_at)=27),released_at TEXT NOT NULL CHECK(length(released_at)=27),PRIMARY KEY(stream_id,quarantine_id)) STRICT"},
];
