/** Postgres undefined_table (`42P01`) or undefined_column (`42703`). */
export function isUndefinedTableError(err: unknown): boolean {
  return (
    typeof err === 'object'
    && err !== null
    && 'code' in err
    && (err.code === '42P01' || err.code === '42703')
  );
}
