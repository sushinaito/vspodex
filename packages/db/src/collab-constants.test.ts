import { describe, expect, it } from 'vitest';
import {
  isOrgChannelSlug,
  orgChannelSlugSqlList,
} from './collab-constants';

describe('isOrgChannelSlug', () => {
  it('accepts org slugs and rejects roster talent slugs', () => {
    expect(isOrgChannelSlug('vspo-official')).toBe(true);
    expect(isOrgChannelSlug('vspo-en')).toBe(true);
    expect(isOrgChannelSlug('kaga-nazuna')).toBe(false);
    expect(isOrgChannelSlug('')).toBe(false);
  });
});

describe('orgChannelSlugSqlList', () => {
  it('returns a parenthesized SQL-safe quoted list', () => {
    expect(orgChannelSlugSqlList()).toBe("('vspo-official','vspo-en')");
  });
});
