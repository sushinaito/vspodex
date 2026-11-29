// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://usage.test/login"}
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ProductUsage } from './product-usage';
import { ProductUsageChoice } from './product-usage-choice';
import { useUsageExposure } from '@/lib/usage/exposure';
import * as client from '@/lib/usage/client';
import { installUsageLocks } from '@/lib/usage/test-support';

const route = vi.hoisted(() => ({ pathname: '/login' }));
vi.mock('next/navigation', () => ({ usePathname: () => route.pathname }));
vi.mock('@/components/auth/viewer-provider', () => ({
  useViewer: () => ({ ready: true, startup: 'ready', supabaseUserId: null, profile: null }),
}));
let root: Root;
let host: HTMLDivElement;
const fetcher = vi.fn();
function Surface() {
  useUsageExposure('music', true);
  return (
    <>
      <ProductUsage />
      <ProductUsageChoice locale="en" />
    </>
  );
}
async function navigate(pathname: string) {
  route.pathname = pathname;
  history.replaceState(null, '', pathname);
  await act(async () => {
    root.render(<Surface />);
    await vi.advanceTimersByTimeAsync(0);
  });
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-24T01:00:00Z'));
  localStorage.clear();
  installUsageLocks();
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  fetcher.mockReset().mockResolvedValue({ ok: true });
  vi.stubGlobal('fetch', fetcher);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
it('starts after leaving login without a visibility/storage/preference event and preserves ordinary navigation', async () => {
  await navigate('/login');
  expect(client.getUsageContext()).toBeNull();
  await navigate('/music');
  const context = client.getUsageContext();
  expect(context).not.toBeNull();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
  });
  expect(JSON.parse(fetcher.mock.calls[0]![1].body).flags).toMatchObject({
    exposed: 4,
    succeeded: 0,
  });
  const finishNote = client.captureUsage();
  await navigate('/watch/youtube/a');
  expect(client.getUsageContext()).toBe(context);
  await act(async () => {
    finishNote('notes');
    await vi.advanceTimersByTimeAsync(120_000);
  });
  expect(JSON.parse(fetcher.mock.calls[1]![1].body).flags.succeeded).toBe(2);
  await navigate('/admin/usage');
  expect(client.getUsageContext()).toBeNull();
  await navigate('/en/music');
  expect(client.getUsageContext()).not.toBeNull();
  expect(client.getUsageContext()).not.toBe(context);
});
it('routes the real privacy buttons through coordinated cleanup and keeps the daily budget', async () => {
  await navigate('/music');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
  });
  const old = client.getUsageContext();
  await act(async () => {
    host.querySelector<HTMLButtonElement>('button')!.click();
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(host.textContent).toContain('Measurement is disabled');
  expect(localStorage.getItem(client.USAGE_STORAGE_KEY)).toBeNull();
  expect(JSON.parse(localStorage.getItem(client.USAGE_BUDGET_KEY)!).batches).toBe(1);
  await act(async () => {
    host.querySelector<HTMLButtonElement>('button')!.click();
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(host.textContent).toContain('Measurement is enabled');
  expect(client.getUsageContext()?.epoch).not.toBe(old?.epoch);
  expect(JSON.parse(localStorage.getItem(client.USAGE_STORAGE_KEY)!).flags).toMatchObject({
    succeeded: 0,
    engaged: false,
  });
});
it.each([true, false])(
  'shows and retries an unsaved preference (opt-out=%s) while keeping collection paused',
  async (off) => {
    await navigate('/music');
    if (!off)
      await act(async () => {
        await client.setUsageOptedOut(true);
      });
    const setItem = Storage.prototype.setItem;
    const writes = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key,
      value,
    ) {
      if (key === client.USAGE_OPTOUT_KEY || key === client.USAGE_CONSENT_KEY)
        throw new DOMException('unavailable', 'QuotaExceededError');
      return setItem.call(this, key, value);
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button')!.click();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(host.querySelector('[role="status"]')!.textContent).toContain(
      'Measurement is paused in this tab',
    );
    expect(host.textContent).toContain('could not be saved for other tabs or future visits');
    expect(host.querySelector('button')!.textContent).toBe('Retry saving preference');
    expect(client.getUsagePreferenceError()).toBe(off);
    expect(client.getUsageContext()).toBeNull();
    writes.mockRestore();
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button')!.click();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(client.getUsagePreferenceError()).toBeNull();
    expect(client.usageOptedOut()).toBe(off);
    expect(host.querySelector('[role="status"]')!.textContent).toBe(
      `Measurement is ${off ? 'disabled' : 'enabled'} for this browser.`,
    );
  },
);
