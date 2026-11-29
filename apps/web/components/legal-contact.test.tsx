import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { getLegalContactEmail } from '@/lib/legal-text';
import { LegalContactForm, LegalContactLink } from './legal-contact';

vi.mock('./feedback-form', () => ({ FeedbackForm: () => <form /> }));
afterEach(() => vi.unstubAllEnvs());

it('uses the configured inbox on a legal page', () => {
  vi.stubEnv('LEGAL_CONTACT_EMAIL', ' legal@example.test ');
  const email = getLegalContactEmail();
  expect(renderToStaticMarkup(<LegalContactLink email={email} locale="en" />)).toContain('mailto:legal@example.test');
  expect(renderToStaticMarkup(<LegalContactForm email={email} locale="en" pagePath="/terms" />)).toBe('');
});

it.each(['', 'invalid address'])('links to the on-page private form when there is no usable inbox', (value) => {
  vi.stubEnv('LEGAL_CONTACT_EMAIL', value);
  const email = getLegalContactEmail();
  expect(renderToStaticMarkup(<LegalContactLink email={email} locale="ja" />)).toContain('href="#legal-contact"');
  const form = renderToStaticMarkup(<LegalContactForm email={email} locale="ja" pagePath="/privacy" />);
  expect(form).toContain('id="legal-contact"');
  expect(form).toContain('<form');
});
