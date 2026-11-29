import { beforeEach, describe, expect, it, vi } from 'vitest';
const snapshot = vi.hoisted(() => vi.fn());
vi.mock('../quota', () => ({ getQuotaSnapshot: snapshot }));
import { ClipQuotaDeferred, createClipQuotaBudget, resetClipQuotaAllowance } from './quota';

const normal = {
  mode: 'normal',
  limit: 100,
  unitsUsed: 0,
  usageDate: '2026-09-11',
};
beforeEach(() => {
  resetClipQuotaAllowance();
  snapshot.mockReset();
  snapshot.mockResolvedValue(normal);
});

describe('optional clip request allowance', () => {
  it.each(['stop', 'live-only'])('denies %s without admitting any request', async (mode) => {
    snapshot.mockResolvedValue({ ...normal, mode });
    await expect(createClipQuotaBudget().beforeRequest(1)).rejects.toBeInstanceOf(
      ClipQuotaDeferred,
    );
  });
  it('stops after a threshold change midway through a run', async () => {
    const budget = createClipQuotaBudget();
    await budget.beforeRequest(1);
    snapshot.mockResolvedValue({ ...normal, mode: 'live-only', unitsUsed: 80 });
    await expect(budget.beforeRequest(1)).rejects.toThrow('quota');
  });
  it('reserves shared headroom across overlapping jobs despite a stale snapshot', async () => {
    snapshot.mockResolvedValue({ ...normal, unitsUsed: 79 });
    const results = await Promise.allSettled([
      createClipQuotaBudget().beforeRequest(1),
      createClipQuotaBudget().beforeRequest(1),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });
  it('does not overspend a run allowance on concurrent requests or refund failures', async () => {
    const budget = createClipQuotaBudget(1);
    const results = await Promise.allSettled([budget.beforeRequest(1), budget.beforeRequest(1)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    await expect(budget.beforeRequest(1)).rejects.toThrow('run_budget');
  });
  it('resets shared reservations only when the Pacific quota day changes', async () => {
    snapshot.mockResolvedValue({ ...normal, unitsUsed: 79 });
    await createClipQuotaBudget().beforeRequest(1);
    await expect(createClipQuotaBudget().beforeRequest(1)).rejects.toThrow();
    snapshot.mockResolvedValue({ ...normal, usageDate: '2026-09-12' });
    await expect(createClipQuotaBudget().beforeRequest(1)).resolves.toBeUndefined();
  });
});
