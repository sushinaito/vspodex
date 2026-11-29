/** A shared exclusive lock queue for independent tab modules in jsdom. */
export function installUsageLocks() {
  let queue: Promise<unknown> = Promise.resolve();
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: (_name: string, _options: LockOptions, job: () => unknown) => {
        const result = queue.then(job);
        queue = result.catch(() => undefined);
        return result;
      },
    },
  });
}
