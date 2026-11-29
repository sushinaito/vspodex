import { readFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isAllowedImageSrc, parseStoredItems, pickText, releaseInputSchema } from './model';

const MEDIA = 'https://media.vspodex.app';
const UPLOAD = `${MEDIA}/updates/2026/0f8fad5b-d9cb-469f-a165-70867728950e.webp`;
const valid = { releaseDate: '2026-09-30', items: [{ kind: 'new', text: { ja: '新機能' } }] };

describe('releaseInputSchema', () => {
  const schema = releaseInputSchema(MEDIA);

  it('accepts one language and drops blank ones', () => {
    const parsed = schema.parse({
      ...valid,
      items: [{ kind: 'fixed', text: { ja: ' 修正 ', en: '   ', 'zh-Hant': '' } }],
    });
    expect(parsed.items[0]!.text).toEqual({ ja: '修正' });
  });

  it('requires at least one filled language and one item', () => {
    expect(schema.safeParse({ ...valid, items: [{ kind: 'new', text: { en: ' ' } }] }).success).toBe(false);
    expect(schema.safeParse({ ...valid, items: [] }).success).toBe(false);
  });

  it('rejects unknown kinds, locales and impossible dates', () => {
    expect(schema.safeParse({ ...valid, items: [{ kind: 'breaking', text: { en: 'x' } }] }).success).toBe(false);
    expect(schema.safeParse({ ...valid, items: [{ kind: 'new', text: { fr: 'x' } }] }).success).toBe(false);
    expect(schema.safeParse({ ...valid, releaseDate: '2026-02-30' }).success).toBe(false);
    expect(schema.safeParse({ ...valid, releaseDate: '30/09/2026' }).success).toBe(false);
  });

  it('keeps links on-site and locale-neutral', () => {
    const withHref = (href: string) => ({
      ...valid,
      items: [{ kind: 'fixed', text: { en: 'x' }, links: [{ href, label: { en: 'stream' } }] }],
    });
    expect(schema.safeParse(withHref('/watch/youtube/wW0MImopVAk')).success).toBe(true);
    expect(schema.safeParse(withHref('/watch/youtube/x?t=90#chat')).success).toBe(true);
    for (const bad of [
      'https://evil.example/', '//evil.example', '/ja/watch/x', '/zh-Hant', 'javascript:alert(1)', '/a b',
      // Review round 1: backslash host swap, traversal into a locale, locale with a query.
      '/\\evil.example', '/a/../ja/watch/x', '/ja?x=1',
      '/%2e%2e/ja/watch', '/a/%2e%2e/ja', '/watch\u0000x', '/watch\tx', '/./ja/x',
    ]) {
      expect(schema.safeParse(withHref(bad)).success, bad).toBe(false);
    }
  });

  it('drops empty link lists and accepts only our screenshot sources', () => {
    const parsed = schema.parse({
      ...valid,
      items: [{ kind: 'improved', text: { en: 'x' }, links: [], compare: { before: '/images/updates/a-before.webp', after: UPLOAD } }],
    });
    expect(parsed.items[0]).not.toHaveProperty('links');
    for (const bad of ['', 'https://evil.example/updates/2026/x.webp', `${MEDIA}/other/x.webp`, '/images/updates/../../secret.webp']) {
      expect(
        schema.safeParse({ ...valid, items: [{ kind: 'new', text: { en: 'x' }, compare: { before: bad, after: UPLOAD } }] }).success,
        bad,
      ).toBe(false);
    }
  });
});

describe('isAllowedImageSrc', () => {
  it('allows repo files always and uploads only with a configured origin', () => {
    expect(isAllowedImageSrc('/images/updates/2026-09-27-watch-before.webp', undefined)).toBe(true);
    expect(isAllowedImageSrc(UPLOAD, undefined)).toBe(false);
    expect(isAllowedImageSrc(UPLOAD, `${MEDIA}/`)).toBe(true);
  });
});

describe('parseStoredItems', () => {
  it('drops malformed stored items instead of throwing', () => {
    const items = parseStoredItems(
      [{ kind: 'new', text: { en: 'ok' } }, { kind: 'nope' }, null, { kind: 'fixed', text: {} }],
      MEDIA,
    );
    expect(items).toEqual([{ kind: 'new', text: { en: 'ok' } }]);
    expect(parseStoredItems('not an array', MEDIA)).toEqual([]);
  });
});

describe('pickText', () => {
  it('prefers the visitor language, then falls back', () => {
    expect(pickText({ ja: 'ja', en: 'en' }, 'en')).toBe('en');
    expect(pickText({ ja: 'ja' }, 'zh-Hant')).toBe('ja');
    expect(pickText({}, 'en')).toBe('');
  });
});

describe('migration 0104 seed', () => {
  it('keeps every seeded release valid and its screenshots present', () => {
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const sql = readFileSync(join(root, '../../packages/db/migrations/0104_release_notes.sql'), 'utf8');
    const rows = [...sql.matchAll(/\('(\d{4}-\d{2}-\d{2})'::date, 'published', '((?:[^']|'')*)'::jsonb/g)];
    expect(rows.map((r) => r[1])).toEqual(['2026-09-28', '2026-09-27', '2026-09-19', '2026-09-12']);
    const schema = releaseInputSchema(undefined);
    for (const [, releaseDate, json] of rows) {
      const parsed = schema.parse({ releaseDate, items: JSON.parse(json!.replace(/''/g, "'")) });
      for (const item of parsed.items) {
        for (const src of item.compare ? [item.compare.before, item.compare.after] : []) {
          expect(existsSync(join(root, 'public', src)), src).toBe(true);
        }
      }
    }
  });
});
