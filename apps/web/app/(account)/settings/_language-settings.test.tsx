// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/components/i18n-provider';

const action = vi.hoisted(() => vi.fn(async (_prev: unknown, fd: FormData) => ({ ok: true as const, locale: fd.get('locale') as 'en' })));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/lib/actions/profile', () => ({ updateLanguageAction: action }));
import { LanguageSettings } from './_language-settings';

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  action.mockClear();
  vi.unstubAllGlobals();
});

// The displayed locale can come from the cookie (an explicit language entry
// URL) while the account still stores another language. Applying the
// displayed language is how the viewer saves it to the account.
it('lets the viewer apply the language already displayed', async () => {
  await act(async () => root.render(<I18nProvider locale="en"><LanguageSettings initialLocale="en" /></I18nProvider>));
  const apply = host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  expect(apply.disabled).toBe(false);
  await act(async () => host.querySelector('form')!.requestSubmit());
  expect(action).toHaveBeenCalledOnce();
  expect((action.mock.calls[0]![1] as FormData).get('locale')).toBe('en');
});
