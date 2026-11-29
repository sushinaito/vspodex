// D1-only columns on public__stream for the worker's archive-availability lane
// (apps/worker/src/lib/youtube-archive-availability.ts). PostgreSQL is frozen and
// never gets them; packages/db/src/d1/schema.ts is generated from PostgreSQL, so
// the column is read and written only through raw SQL (the websub columns are the
// precedent). The CHECK is the installer's own timestamp check (schema.mjs), so
// the column holds NULL or the 27-character D1 stamp only.
const c='archive_unavailable_at';
const stampCheck=`length(${c})=27 AND ${c} GLOB '????-??-??T??:??:??.??????Z' AND substr(${c},1,4)<>'0000' AND substr(${c},21,6) NOT GLOB '*[^0-9]*' AND strftime('%Y-%m-%dT%H:%M:%S',substr(${c},1,19)||'Z')=substr(${c},1,19)`;

export const streamAvailabilitySchemaStatements=Object.freeze([
  // When the lane last confirmed the archive private or removed on YouTube; NULL while it is available or unchecked.
  {id:'stream-archive-unavailable-at',sql:`ALTER TABLE public__stream ADD COLUMN ${c} TEXT CHECK (${c} IS NULL OR coalesce((${stampCheck}),0))`},
  // The flagged rows, read in full by every daily run so a re-published archive clears: keyed by id so the run pages
  // through them in id order. Empty for almost every row.
  {id:'stream-archive-unavailable-idx',sql:`CREATE INDEX public__stream_archive_unavailable_idx ON public__stream(id) WHERE ${c} IS NOT NULL`},
].map(Object.freeze));
