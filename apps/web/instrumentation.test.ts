import { afterEach, expect, it, vi } from 'vitest';

const sentry = vi.hoisted(() => ({ loaded: vi.fn(), captureRequestError: vi.fn() }));
vi.mock('@sentry/nextjs', () => { sentry.loaded(); return { captureRequestError: sentry.captureRequestError }; });
afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); vi.clearAllMocks(); });

it('never evaluates the Node Sentry SDK in workerd, including the error hook', async () => {
  vi.stubGlobal('navigator', { userAgent: 'Cloudflare-Workers' });
  const { onRequestError } = await import('./instrumentation');
  await onRequestError(new Error('fixture'), {} as never, {} as never);
  expect(sentry.loaded).not.toHaveBeenCalled();
  expect(sentry.captureRequestError).not.toHaveBeenCalled();
});

it('retains Node request capture and drops expected client disconnects', async () => {
  vi.stubGlobal('navigator', { userAgent: 'Node.js' });
  const { onRequestError } = await import('./instrumentation');
  await onRequestError(new Error('The destination stream closed early.'), {} as never, {} as never);
  expect(sentry.captureRequestError).not.toHaveBeenCalled();
  const error = new Error('unexpected');
  await onRequestError(error, {} as never, {} as never);
  expect(sentry.captureRequestError).toHaveBeenCalledWith(error, {}, {});
});
