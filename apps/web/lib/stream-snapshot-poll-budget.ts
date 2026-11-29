type Status = 'scheduled' | 'live' | 'ended';

/** Reconcile ended SSR/status briefly, including failed requests, then stop. */
export function createSnapshotPollBudget(initialStatus: Status, now = Date.now) {
  let status = initialStatus;
  let attempts = 0;
  let startedAt: number | null = null;
  const canContinue = () => status !== 'ended' || (attempts < 8 && (startedAt === null || now() - startedAt < 120_000));
  return {
    canContinue,
    admit() {
      if (!canContinue()) return false;
      if (status === 'ended') {
        startedAt ??= now();
        attempts++;
      }
      return true;
    },
    observe(next: Status) {
      if (next !== status) {
        status = next;
        attempts = 0;
        startedAt = next === 'ended' ? now() : null;
      }
    },
  };
}
