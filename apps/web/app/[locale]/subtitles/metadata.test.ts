import { describe, expect, it, vi } from 'vitest';
vi.mock('@/lib/subtitles/catalog', () => ({ SUBTITLE_PAGE_SIZE: 24 }));
import { generateMetadata } from './page';
import robots from '@/app/robots';

describe('subtitle catalog crawler budget', () => {
  it('keeps the entry page indexable but prevents traversal of filter combinations', async () => {
    const params = Promise.resolve({ locale: 'zh-Hant' });
    const entry = await generateMetadata({ params, searchParams: Promise.resolve({}) });
    expect(entry.robots).toBeUndefined();
    for (const query of [{ page: '2' }, { type: 'chat', member: 'test' }]) {
      const metadata = await generateMetadata({ params, searchParams: Promise.resolve(query) });
      expect(metadata.robots).toEqual({ index: false, follow: false });
    }
  });
  it('disallows query URLs for each locale without blocking the bare page', () => {
    const rules = robots().rules;
    const policy = Array.isArray(rules) ? rules.find((rule) => rule.userAgent === '*') : rules;
    expect(policy?.disallow).toEqual(expect.arrayContaining([
      '/subtitles?', '/zh-Hant/subtitles?', '/zh-Hans/subtitles?', '/ja/subtitles?', '/en/subtitles?',
    ]));
    expect(policy?.disallow).not.toContain('/subtitles');
  });
});
