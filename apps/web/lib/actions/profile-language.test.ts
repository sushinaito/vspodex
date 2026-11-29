import { beforeEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ session: vi.fn(), updateProfile: vi.fn(), cookies: vi.fn(), revalidatePath: vi.fn(), revalidatePublicPath: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ getSession: state.session }));
vi.mock('@/lib/auth/account-settings-store', () => ({ getAccountSettingsStore: () => ({ updateProfile: state.updateProfile }) }));
vi.mock('next/cache', () => ({ revalidatePath: state.revalidatePath }));
vi.mock('next/headers', () => ({ cookies: state.cookies }));
vi.mock('@/lib/cache/revalidate-public', () => ({ revalidatePublicPath: state.revalidatePublicPath }));
import { saveAccountLanguageAction } from './profile';

beforeEach(() => {
  vi.clearAllMocks();
  state.session.mockResolvedValue({ profile: { id: 'owner' } });
  state.updateProfile.mockResolvedValue(undefined);
});

/**
 * The header language pills set the `ts-locale` cookie in the browser and
 * re-render. For a signed-in viewer they also save the account language, so a
 * fresh browser (no cookie yet) opens in the language they picked. That save
 * must be one bounded write and nothing else: no cookie write (which would make
 * Next re-render the page a second time) and no path revalidation (which would
 * invalidate shared home caches on every click).
 */
it('saves the signed-in account language without cookies or revalidation', async () => {
  expect(await saveAccountLanguageAction('ja')).toEqual({ ok: true });
  expect(state.updateProfile).toHaveBeenCalledOnce();
  expect(state.updateProfile).toHaveBeenCalledWith('owner', expect.objectContaining({ uiLanguage: 'ja' }));
  expect(state.cookies).not.toHaveBeenCalled();
  expect(state.revalidatePath).not.toHaveBeenCalled();
  expect(state.revalidatePublicPath).not.toHaveBeenCalled();
});

it('writes nothing for an unknown locale or a signed-out request', async () => {
  expect(await saveAccountLanguageAction('xx')).toEqual({ ok: false });
  state.session.mockResolvedValue(null);
  expect(await saveAccountLanguageAction('en')).toEqual({ ok: false });
  expect(state.updateProfile).not.toHaveBeenCalled();
});
