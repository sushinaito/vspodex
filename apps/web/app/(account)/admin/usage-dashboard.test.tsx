// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { UsageDashboard } from './_usage-dashboard';
import { emptySnapshot } from '@/lib/usage/model';

it('shows browser activity without presenting unmeasured accounts as zero', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<UsageDashboard snapshot={{
      ...emptySnapshot('ready', 'preview'), identityMode: 'browser', today: '2026-09-27',
      trackingSince: '2026-09-25',
      days: ['2026-09-26', '2026-09-27'].map((date) => ({
        date, accounts: null, visitors: 5, browsers: 3, batches: 4, partial: false,
        features: [{ exposed: 5, attempted: 3, succeeded: 3, failed: 0 }],
      })),
    }} />));
    expect(host.textContent).toContain('3 browser identities');
    expect(host.querySelector('option[value="accounts"]')).toBeNull();
    expect(host.textContent).not.toContain('Repeat accounts');
    expect(host.textContent).toContain('1/7 days included in averages');
    expect(host.textContent).toContain('Account identities and repeat use are not collected');
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-pressed="false"]')!.click());
    expect(host.textContent).toContain('1/30 days included in averages');
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
