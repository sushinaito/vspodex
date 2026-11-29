import { describe, expect, it } from 'vitest';
import { NAV_GROUPS } from './nav-groups';

describe('NAV_GROUPS', () => {
  // Owner, 2026-10-09: the news page sits in Explore right under Clips, not in its own Event group.
  it('links the news & events page in Explore, right under Clips, with no retired campaign items', () => {
    expect(NAV_GROUPS.map((g) => g.labelKey)).toEqual(['nav.explore', 'nav.personal']);
    expect(NAV_GROUPS[0]!.items.map((i) => i.key)).toEqual(['home', 'clips', 'events', 'subtitles', 'music', 'channels', 'category']);
    expect(NAV_GROUPS[0]!.items[2]).toMatchObject({ key: 'events', href: '/events', icon: 'news', labelKey: 'nav.news' });
    expect(NAV_GROUPS.flatMap((g) => g.items).some((i) => i.href.includes('cr-cup'))).toBe(false);
  });
});
