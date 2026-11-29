// @vitest-environment jsdom

import { act, Component, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/components/i18n-provider';

const action = vi.hoisted(() => ({ submit: vi.fn() }));
vi.mock('@/lib/actions/feedback', () => ({ submitFeedbackAction: action.submit }));

import { FeedbackForm } from './feedback-form';

// The sidebar dialog renders this form in the root layout. A rejected action
// call (an HTTP 500 from the server, a dropped connection) must leave an
// error message in the form, never reach global-error.
class Boundary extends Component<{ onError: (error: unknown) => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: unknown) { this.props.onError(error); }
  render() { return this.state.failed ? <p>boundary</p> : this.props.children; }
}

describe('FeedbackForm', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    action.submit.mockReset();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it('shows the unavailable message when the action call itself fails', async () => {
    action.submit.mockRejectedValue(new Error('An unexpected response was received from the server.'));
    const onSuccess = vi.fn();
    await act(async () => root.render(<I18nProvider locale="en"><FeedbackForm onSuccess={onSuccess} /></I18nProvider>));
    const textarea = host.querySelector('textarea')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(textarea, 'The live tile stayed stale.');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { host.querySelector('form')!.requestSubmit(); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(action.submit).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("Feedback can't be sent right now. Please try again later.");
    expect(onSuccess).not.toHaveBeenCalled();
    expect((host.querySelector('textarea') as HTMLTextAreaElement).value).toBe('The live tile stayed stale.');
  });

  // Next's control flow works by throwing: a redirect from the action must
  // reach Next's own handling, not become the unavailable message.
  it('lets a redirect rejected by the action escape the form', async () => {
    const { redirect } = await import('next/navigation');
    let signal: unknown;
    try { redirect('/login'); } catch (thrown) { signal = thrown; }
    action.submit.mockRejectedValue(signal);
    const caught = vi.fn();
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    await act(async () => root.render(<I18nProvider locale="en"><Boundary onError={caught}><FeedbackForm /></Boundary></I18nProvider>));
    const textarea = host.querySelector('textarea')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(textarea, 'The live tile stayed stale.');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { host.querySelector('form')!.requestSubmit(); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    quiet.mockRestore();
    expect(caught).toHaveBeenCalledWith(signal);
    expect(host.textContent).not.toContain("Feedback can't be sent right now.");
  });
});
