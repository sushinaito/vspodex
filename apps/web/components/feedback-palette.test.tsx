// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { CommandPaletteTrigger } from './command-palette-trigger';
import { FeedbackDialog } from './feedback-dialog';
import { I18nProvider } from './i18n-provider';

vi.mock('next/navigation', () => ({ usePathname: () => '/en', useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/lib/actions/feedback', () => ({ submitFeedbackAction: vi.fn() }));
vi.mock('@/components/auth/viewer-provider', () => ({ useViewer: () => ({ ready: true, supabaseUserId: null }) }));

function FeedbackWithShortcuts() {
  const [open, setOpen] = useState(true);
  return (
    <I18nProvider locale="en">
      <CommandPaletteTrigger />
      {open && <FeedbackDialog onClose={() => setOpen(false)} />}
    </I18nProvider>
  );
}

afterEach(() => vi.unstubAllGlobals());

it('returns from command search to the unsent feedback draft on Escape', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ channels: [], streams: [] }) }));
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<FeedbackWithShortcuts />));
    const draft = document.querySelector('textarea')!;
    draft.focus();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(draft, 'My unsent feedback');
      draft.dispatchEvent(new Event('input', { bubbles: true }));
      draft.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(2);
    const search = document.querySelector<HTMLInputElement>('input[role="combobox"]')!;
    search.focus();
    await act(async () => {
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(document.activeElement).toBe(draft);
    expect(draft.value).toBe('My unsent feedback');
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
