import { FeedbackForm } from '@/components/feedback-form';
import { translate, type Locale } from '@/lib/i18n';

interface Props {
  locale: Locale;
  email: string | null;
}

export function LegalContactLink({ locale, email }: Props) {
  return email
    ? <a href={`mailto:${email}`} className="ts-link">{email}</a>
    : <a href="#legal-contact" className="ts-link">{translate(locale, 'legal.contactForm')}</a>;
}

export function LegalContactForm({ locale, email, pagePath }: Props & { pagePath: string }) {
  if (email) return null;
  return (
    <section id="legal-contact" className="space-y-3">
      <h2 className="text-lg font-semibold text-[var(--ts-accent-text)]">{translate(locale, 'legal.contactForm')}</h2>
      <p>{translate(locale, 'legal.contactInstructions')}</p>
      <FeedbackForm pagePath={pagePath} initialCategory="other" />
    </section>
  );
}
