// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/components/i18n-provider';
import { ANON_FOLLOWS_STORAGE_KEY, readAnonFollows } from '@/lib/favorites/anon-follows';
import { MAX_ONBOARDING_FOLLOWS } from '@/lib/onboarding';

const complete = vi.hoisted(() =>
  vi.fn<(input: { followedChannelIds: string[]; oshiChannelId: string | null }) => Promise<{
    ok: true;
    data: { accentColor: null };
  }>>(async () => ({ ok: true, data: { accentColor: null } })),
);
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock('@/lib/actions/onboarding', () => ({
  completeOnboardingAction: complete,
  skipOnboardingAction: vi.fn(async () => ({ ok: true })),
}));
vi.mock('@/components/theme-provider', () => ({ useTheme: () => ({ adoptAccent: vi.fn() }) }));
import { WelcomeFlow, type ChannelOption } from './_flow';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const channel = (n: number): ChannelOption => ({
  id: uuid(n),
  slug: `member-${n}`,
  displayName: `Member ${n}`,
  avatarUrl: null,
  accentColor: null,
  aliases: null,
});

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  localStorage.clear();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  complete.mockClear();
  vi.unstubAllGlobals();
});

/**
 * Failure mode: guest follows are kept locally (up to 100), but onboarding
 * imports at most MAX_ONBOARDING_FOLLOWS of the channels it offers, and the
 * viewer can untick any of them. Finishing onboarding must remove only the ids
 * that were saved to the account; every other guest follow stays on the device
 * instead of being deleted with no server copy.
 */
it('keeps guest follows that were not saved to the account', async () => {
  const offered = Array.from({ length: 14 }, (_, i) => channel(i + 1));
  const notOffered = uuid(50);
  localStorage.setItem(
    ANON_FOLLOWS_STORAGE_KEY,
    JSON.stringify([...offered.map((c) => c.id), notOffered]),
  );

  await act(async () =>
    root.render(
      <I18nProvider locale="en">
        <WelcomeFlow channels={offered} nextUrl="/" initial={{ oshiChannelId: null, displayName: 'Viewer' }} />
      </I18nProvider>,
    ),
  );
  await act(async () => { await Promise.resolve(); });

  const card = (name: string) =>
    [...host.querySelectorAll<HTMLButtonElement>('button[role="checkbox"]')].find((b) => b.textContent?.includes(name))!;
  expect(host.querySelectorAll('button[role="checkbox"][aria-checked="true"]')).toHaveLength(MAX_ONBOARDING_FOLLOWS);

  // Untick one imported follow, then finish.
  await act(async () => card('Member 3').click());
  await act(async () => host.querySelector<HTMLButtonElement>('.ts-welcome-actions .ts-button-primary')!.click());
  await act(async () => { await Promise.resolve(); });

  expect(complete).toHaveBeenCalledOnce();
  const saved = complete.mock.calls[0]![0].followedChannelIds;
  expect(saved).toHaveLength(MAX_ONBOARDING_FOLLOWS - 1);
  expect(saved).not.toContain(uuid(3));
  // Only the saved ids leave the device: the unticked one, the two over the
  // cap and the one onboarding never offered all remain.
  expect(readAnonFollows()).toEqual([uuid(3), uuid(13), uuid(14), notOffered]);
});
