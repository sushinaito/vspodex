import { existsSync } from 'node:fs';
import { join } from 'node:path';

// Match the local demo's explicit PostgreSQL installation and platform defaults.
export const pg17Bin = [
  process.env.TSUBAKI_PG_BIN,
  '/opt/homebrew/opt/postgresql@17/bin',
  '/usr/local/opt/postgresql@17/bin',
  '/usr/lib/postgresql/17/bin',
].find(path => path && existsSync(join(path, 'initdb')));
