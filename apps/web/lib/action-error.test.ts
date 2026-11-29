import { describe, expect, it } from 'vitest';
import { actionError, actionErrorText } from './action-error';
import { translate } from './i18n';

const en = (key: Parameters<typeof translate>[1], values?: Record<string, string | number>) =>
  translate('en', key, values);
const ja = (key: Parameters<typeof translate>[1], values?: Record<string, string | number>) =>
  translate('ja', key, values);

describe('actionError', () => {
  it('is the bare key without values, and carries values as a query', () => {
    expect(actionError('actionError.rateLimited')).toBe('actionError.rateLimited');
    expect(actionError('actionError.favoriteLimit', { max: 200 })).toBe('actionError.favoriteLimit?max=200');
  });
});

describe('actionErrorText', () => {
  it('translates a key in the viewer locale, with its values', () => {
    expect(actionErrorText(en, actionError('actionError.favoriteLimit', { max: 200 }))).toContain('200');
    expect(actionErrorText(ja, 'actionError.rateLimited')).toBe(translate('ja', 'actionError.rateLimited'));
  });

  it('passes an untranslated sentence through unless a fallback is given', () => {
    expect(actionErrorText(en, 'Music tables are not migrated yet.')).toBe('Music tables are not migrated yet.');
    expect(actionErrorText(en, 'An error occurred in the Server Components render.', 'actionError.generic')).toBe(
      translate('en', 'actionError.generic'),
    );
  });

  it('falls back for non-strings', () => {
    expect(actionErrorText(en, undefined, 'actionError.generic')).toBe(translate('en', 'actionError.generic'));
    expect(actionErrorText(en, undefined)).toBe('');
  });
});
