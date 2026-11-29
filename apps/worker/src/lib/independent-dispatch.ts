/** Single-flight lane: slow classifier calls cannot postpone independent work,
 * and a slow lane cannot overlap itself or create an unbounded task queue. */
export function createIndependentDispatch(intervalMs: number, now = Date.now) {
  let running = false;
  let next = 0;
  return (work: () => Promise<unknown>, failed: (error: unknown) => void): Promise<unknown> | undefined => {
    if (running || now() < next) return;
    next = now() + intervalMs;
    running = true;
    return Promise.resolve().then(work).catch(failed).finally(() => { running = false; });
  };
}

/** Maintenance already owns a configurable throttle internally. */
export function createMaintenanceDispatch(now = Date.now) {
  return createIndependentDispatch(0, now);
}
