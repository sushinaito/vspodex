/** Private scratch exists only within one atomic maintenance batch. Raw samples
 * never leave D1; no retained queue, timer or import source table is added. */
export const viewerRetentionSourceFingerprints = {
  maintain_viewer_snapshots: '57164f88b7aacf1823af6fb9b1489f5b',
};
export const viewerRetentionSchemaStatements = [{
  id: 'app-viewer-maintenance',
  sql: `CREATE TABLE app_viewer_maintenance (
    id INTEGER PRIMARY KEY CHECK(id=1),
    row_limit INTEGER NOT NULL CHECK(row_limit BETWEEN 1 AND 6000),
    retention_days INTEGER NOT NULL CHECK(retention_days BETWEEN 31 AND 180),
    allow_conversion INTEGER NOT NULL CHECK(allow_conversion IN (0,1)),
    observed_enabled INTEGER CHECK(observed_enabled IN (0,1)),
    observed_present INTEGER CHECK(observed_present IN (0,1)),
    at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z'),
    started_ms INTEGER NOT NULL DEFAULT(CAST(unixepoch('subsec')*1000 AS INTEGER)),
    timeout_ms INTEGER NOT NULL CHECK(timeout_ms BETWEEN 1 AND 10000),
    cursor_id TEXT,cursor_bucket TEXT,selected_id TEXT,expiry TEXT,cutoff TEXT,active INTEGER,
    expired_raw INTEGER NOT NULL DEFAULT 0,expired_rollups INTEGER NOT NULL DEFAULT 0,
    remaining INTEGER NOT NULL DEFAULT 0,picked_count INTEGER NOT NULL DEFAULT 0,
    picked_end TEXT,complete_end TEXT,rolled INTEGER NOT NULL DEFAULT 0,
    expected_added INTEGER NOT NULL DEFAULT 0,buckets INTEGER NOT NULL DEFAULT 0,
    picked TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(picked) AND length(CAST(picked AS BLOB))<=1048576),
    valid INTEGER NOT NULL DEFAULT 1 CHECK(valid=1)
  ) STRICT`,
}, {
  id: 'app-viewer-maintenance-expected',
  sql: `CREATE TABLE app_viewer_maintenance_expected (
    stream_id TEXT NOT NULL,bucket_start TEXT NOT NULL,
    first_at TEXT NOT NULL,first_viewers INTEGER NOT NULL,
    last_at TEXT NOT NULL,last_viewers INTEGER NOT NULL,
    min_at TEXT NOT NULL,min_viewers INTEGER NOT NULL,
    max_at TEXT NOT NULL,max_viewers INTEGER NOT NULL,
    sample_count INTEGER NOT NULL,viewer_sum INTEGER NOT NULL,
    added INTEGER NOT NULL CHECK(added BETWEEN 1 AND 6000),
    PRIMARY KEY(stream_id,bucket_start)
  ) STRICT, WITHOUT ROWID`,
}];
