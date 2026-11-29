-- Search rows-read ledger (apps/web/cloudflare/search-budget.ts). Dedicated D1
-- database; never apply to the application, product-usage or tag-cache database.
-- No IP addresses and no query text are stored: `client` is '' for the global
-- windows or a 32-hex HMAC of the UTC day and the masked client address, and
-- windows are UTC labels (dYYYY-MM-DD, hYYYY-MM-DDTHH). Rows are pruned after
-- two days. No secondary indexes: every access is by primary key, except the
-- in-flight sum and the reclaim of stale tickets, which read the ticket table:
-- it holds only outstanding requests (at most the in-flight cap / 150K rows).
CREATE TABLE search_budget_window (
  win TEXT NOT NULL,
  client TEXT NOT NULL,
  reserved INTEGER NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  charged INTEGER NOT NULL DEFAULT 0 CHECK (charged >= 0),
  actual INTEGER NOT NULL DEFAULT 0 CHECK (actual >= 0),
  admitted INTEGER NOT NULL DEFAULT 0 CHECK (admitted >= 0),
  alerted INTEGER NOT NULL DEFAULT 0 CHECK (alerted >= 0),
  PRIMARY KEY (win, client)
) STRICT, WITHOUT ROWID;
CREATE TABLE search_budget_ticket (
  id TEXT NOT NULL PRIMARY KEY,
  day TEXT NOT NULL,
  hour TEXT NOT NULL,
  client TEXT NOT NULL,
  reserved INTEGER NOT NULL CHECK (reserved > 0),
  created_ms INTEGER NOT NULL
) STRICT, WITHOUT ROWID;
