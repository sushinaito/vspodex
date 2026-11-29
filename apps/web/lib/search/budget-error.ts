/**
 * Thrown before any D1 statement when the request's search admission refuses
 * it (plan: D1 search rows-read guard). No imports: the Workers entry and the
 * OpenNext server bundle each carry a copy, so callers test the code, not the
 * class identity.
 */
export class SearchBusyError extends Error {
  readonly code = 'SEARCH_BUSY';
  readonly retryAfterSeconds: number;
  constructor(retryAfterSeconds: number) {
    super('Search is busy');
    this.name = 'SearchBusyError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export function isSearchBusyError(error: unknown): error is SearchBusyError {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'SEARCH_BUSY';
}
