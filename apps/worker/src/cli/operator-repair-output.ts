/**
 * Output shared by the operator repair commands: exactly one JSON result line
 * on stdout, `{"<command key>": {...}}`. A refusal or an unknown outcome is
 * printed first and then thrown, so the process exits non-zero with the reason
 * on stderr and the printed state still available to the operator.
 */
export interface RepairRefusal { rule: string; reason: string }

export function emitRepair<T extends Record<string, unknown>>(key: string, result: T): T {
  console.log(JSON.stringify({ [key]: result }));
  return result;
}

export function refuse(result: Record<string, unknown>, command: string, refusal: RepairRefusal): never {
  throw Object.assign(new Error(`${command} refused (${refusal.rule}): ${refusal.reason}. Nothing was written.`), { report: result });
}

/** Never retried. The cause goes last so the operator sees it without it shaping the advice. */
export function unknownOutcome(result: Record<string, unknown>, command: string, inspect: string, cause: unknown): never {
  const message = cause instanceof Error ? cause.message : String(cause);
  throw Object.assign(new Error(`${command}: the outcome is unknown and nothing was retried. Inspect before another command: ${inspect} (cause: ${message})`),
    { report: result, cause });
}

/** One shell word, for printed commands an operator copies. */
export const shellWord = (value: string): string => /^[A-Za-z0-9_.:@%+=,/-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
