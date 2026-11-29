/** Back off empty catalogue discovery without adding a timer or DB query. */
export function createClassifierDispatch(now = Date.now) {
  let generation = 0;
  const state = {
    running: false,
    emptyStreak: 0,
    nextEligibleAt: 0,
    started: 0,
    skipped: 0,
    wakeups: 0,
    emptyResults: 0,
    errors: 0,
    classified: 0,
    streamsSkipped: 0,
    // Ticks that threw, or that classified nothing while at least one stream
    // failed on its own. Reset by the next tick that classifies anything.
    consecutiveFailedTicks: 0,
    // Ticks that classified nothing because the batch hit an expected daily
    // cap: our request ledger's daily budget, or every model exhausted for the
    // Pacific day. They leave the failure streak where it was. A batch deferred
    // by an account or billing pause counts as a failed tick instead.
    deferredTicks: 0,
    lastClassifiedAt: null as string | null,
    lastFailureAt: null as string | null,
  };
  const wake = () => {
    generation += 1;
    state.wakeups += 1;
    state.emptyStreak = 0;
    state.nextEligibleAt = 0;
  };
  return {
    snapshot: () => ({ ...state }),
    wake,
    async observeCommittedPoll<T extends { visible: boolean }>(poll: Promise<T>): Promise<T> {
      const verdict = await poll;
      // The transaction promise resolves after COMMIT. Notify per successful
      // channel so a rejected sibling cannot suppress a later commit's wake.
      if (verdict.visible) wake();
      return verdict;
    },
    dispatch(
      work: () => Promise<{
        picked: number; classified?: number; skipped?: number;
        /** Skipped for an expected daily cap; every other skip except `blocked` is a failure. */
        deferred?: number; deferredByFailure?: number; blocked?: number;
      }>,
      failed: (error: unknown) => void,
    ) {
      if (state.running || now() < state.nextEligibleAt) { state.skipped += 1; return; }
      const admittedGeneration = generation;
      const admittedNextUtcDay = (Math.floor(now() / 86_400_000) + 1) * 86_400_000;
      state.running = true;
      state.started += 1;
      return Promise.resolve().then(work).then((result) => {
        const classified = result.classified ?? 0;
        const skipped = result.skipped ?? 0;
        const deferred = result.deferred ?? 0;
        // Safety refusals are verdicts on one stream (durably blocked), not
        // classifier failures. `deferredByFailure` (account or billing pauses)
        // stays in the failed count. Without the breakdown every skip fails.
        const failedStreams = skipped - deferred - (result.blocked ?? 0);
        const timestamp = now();
        state.classified += classified;
        state.streamsSkipped += skipped;
        if (classified > 0) {
          state.consecutiveFailedTicks = 0;
          state.lastClassifiedAt = new Date(timestamp).toISOString();
        } else if (result.picked > 0 && failedStreams > 0) {
          state.consecutiveFailedTicks += 1;
          state.lastFailureAt = new Date(timestamp).toISOString();
        } else if (result.picked > 0 && deferred > 0) {
          state.deferredTicks += 1;
        }
        if (result.picked === 0) state.emptyResults += 1;
        // A committed change observed during a slow selection must survive its
        // earlier empty result. The next normal poll tick will dispatch again.
        if (generation !== admittedGeneration) return;
        if (result.picked > 0) {
          state.emptyStreak = 0; state.nextEligibleAt = 0; return;
        }
        state.emptyStreak = Math.min(state.emptyStreak + 1, 4);
        const delay = Math.min(60_000 * 2 ** (state.emptyStreak - 1), 300_000);
        // A pre-midnight selection can resolve with yesterday's empty budget.
        // Its admission boundary stays authoritative even after that boundary.
        state.nextEligibleAt = Math.min(timestamp + delay, admittedNextUtcDay);
      }).catch((error) => {
        const timestamp = now();
        state.errors += 1;
        state.consecutiveFailedTicks += 1;
        state.lastFailureAt = new Date(timestamp).toISOString();
        if (generation === admittedGeneration) {
          state.emptyStreak = 0; state.nextEligibleAt = timestamp + 30_000;
        }
        failed(error);
      }).finally(() => { state.running = false; });
    },
  };
}

export type ClassifierDispatch = ReturnType<typeof createClassifierDispatch>;

export const classifierDispatch = createClassifierDispatch();
