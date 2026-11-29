import { withQueryDeadline } from '@tsukimi/db';

export const HOME_READ_DEADLINE_MS = 8_000;

export class HomeReadTimeoutError extends Error {
  constructor() {
    super(`Home feed exceeded ${HOME_READ_DEADLINE_MS}ms`);
    this.name = 'HomeReadTimeoutError';
  }
}

/** Required data failure must reach the route error boundary, never an empty feed.
 * The deadline also cancels request-owned queries. Cache refreshes own their budget. */
export async function withHomeReadDeadline<T>(run: () => Promise<T>): Promise<T> {
  return withQueryDeadline(HOME_READ_DEADLINE_MS, run, {
    error: () => {
      console.warn('[home:required] feed deadline exceeded');
      return new HomeReadTimeoutError();
    },
  });
}
