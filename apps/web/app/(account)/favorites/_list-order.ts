/**
 * Pure list moves for the /favorites chips. Each returns the SAME array when
 * nothing would change, so callers can skip a no-op save by identity.
 */

/** Move the row with `id` to position `to` (clamped). */
export function moveRow<T extends { id: string }>(rows: T[], id: string, to: number): T[] {
  const from = rows.findIndex((r) => r.id === id);
  if (from < 0) return rows;
  const target = Math.max(0, Math.min(rows.length - 1, to));
  if (target === from) return rows;
  const next = rows.slice();
  const [moved] = next.splice(from, 1);
  next.splice(target, 0, moved!);
  return next;
}

/** Put a removed row back at its old position (clamped), unless it is already there. */
export function reinsertRow<T extends { id: string }>(rows: T[], row: T, index: number): T[] {
  if (rows.some((r) => r.id === row.id)) return rows;
  const next = rows.slice();
  next.splice(Math.max(0, Math.min(next.length, index)), 0, row);
  return next;
}
