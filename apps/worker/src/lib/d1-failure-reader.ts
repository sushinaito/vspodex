/**
 * Reads the D1 receipt off an error. The D1 attach sets it, so a PostgreSQL
 * build logs without bundling the D1 client.
 */
export type D1FailureReceipt = { stage: unknown; httpStatus: unknown; requestId: unknown; code: unknown };
let reader: (error: unknown) => D1FailureReceipt | undefined = () => undefined;
export const readD1Failure = (error: unknown) => reader(error);
export function setD1FailureReader(next: typeof reader) { reader = next; }
