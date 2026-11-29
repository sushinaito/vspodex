/** Explicit opt-in. Unset or `0` retains the deployed behavior for rollback. */
export function webQuotaSavingsEnabled(): boolean {
  return process.env.WEB_QUOTA_SAVINGS_ENABLED === '1';
}
