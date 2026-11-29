/** SHOW uses a unit suffix (e.g. 1min, 2min); startup parameters may be ignored. */
export function statementTimeoutMs(value: string | undefined): number | null {
  const match = value?.match(/^(\d+)\s*(ms|s|min|h|d)?$/);
  if (!match) return null;
  const units: Record<string, number> = { ms: 1, s: 1000, min: 60_000, h: 3_600_000, d: 86_400_000 };
  const unit = units[match[2] ?? 'ms'];
  return unit == null ? null : Number(match[1]) * unit;
}
