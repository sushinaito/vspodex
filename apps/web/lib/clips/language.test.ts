import { describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { clipLanguageIn, getViewerFacingClipLanguage } from './language';

describe('getViewerFacingClipLanguage', () => {
  it('keeps every clip in the channel language when video evidence conflicts', () => {
    expect(getViewerFacingClipLanguage('en', 'ja')).toBe('en');
  });

  it('keeps clips unclassified until the channel has a verdict', () => {
    expect(getViewerFacingClipLanguage(null, 'zh-Hant')).toBeNull();
    expect(getViewerFacingClipLanguage(null, null)).toBeNull();
  });
});

describe('clipLanguageIn', () => {
  it('filters only on the channel verdict, never the legacy per-video value', () => {
    const query = new PgDialect().sqlToQuery(clipLanguageIn(['en', 'ja']));

    expect(query.sql).toContain('"clip_channel"."language" IN ($1, $2)');
    expect(query.sql).not.toContain('clip_video');
    expect(query.params).toEqual(['en', 'ja']);
  });
});
