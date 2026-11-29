-- Dedicated analytics database; never apply to the OpenNext tag-cache database.
-- D1 enables foreign keys. No account IDs, content, IPs or raw events are stored.
PRAGMA foreign_keys = ON;
CREATE TABLE usage_control (
  scope TEXT PRIMARY KEY CHECK (scope IN ('production','preview')),
  started TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE usage_day (
  scope TEXT NOT NULL,
  day TEXT NOT NULL,
  batches INTEGER NOT NULL DEFAULT 0 CHECK (batches BETWEEN 0 AND 3000),
  identities INTEGER NOT NULL DEFAULT 0 CHECK (identities BETWEEN 0 AND 1000),
  capped INTEGER NOT NULL DEFAULT 0 CHECK (capped IN (0,1)),
  partial INTEGER NOT NULL DEFAULT 0 CHECK (partial IN (0,1)),
  PRIMARY KEY (scope,day)
) WITHOUT ROWID;
CREATE TABLE usage_browser (
  scope TEXT NOT NULL,
  day TEXT NOT NULL,
  visitor TEXT NOT NULL CHECK (length(visitor)=36),
  exposed INTEGER NOT NULL CHECK (exposed BETWEEN 0 AND 127),
  attempted INTEGER NOT NULL CHECK (attempted BETWEEN 0 AND 127),
  succeeded INTEGER NOT NULL CHECK (succeeded BETWEEN 0 AND 127),
  failed INTEGER NOT NULL CHECK (failed BETWEEN 0 AND 127),
  engaged INTEGER NOT NULL CHECK (engaged IN (0,1)),
  limited INTEGER NOT NULL CHECK (limited IN (0,1)),
  PRIMARY KEY (scope,day,visitor),
  FOREIGN KEY (scope,day) REFERENCES usage_day(scope,day) ON DELETE CASCADE
) WITHOUT ROWID;

-- These triggers count the successful UPSERT atomically with the user row.
-- Admission happens in that statement's WHERE clause inside a D1 batch.
CREATE TRIGGER usage_browser_insert AFTER INSERT ON usage_browser BEGIN
  UPDATE usage_day SET batches=batches+1, identities=identities+1,
    partial=partial|NEW.limited,
    capped=(batches+1 >= CASE NEW.scope WHEN 'production' THEN 3000 ELSE 75 END)
    WHERE scope=NEW.scope AND day=NEW.day;
END;
CREATE TRIGGER usage_browser_update AFTER UPDATE ON usage_browser BEGIN
  UPDATE usage_day SET batches=batches+1,
    partial=partial|NEW.limited,
    capped=(batches+1 >= CASE NEW.scope WHEN 'production' THEN 3000 ELSE 75 END)
    WHERE scope=NEW.scope AND day=NEW.day;
END;
