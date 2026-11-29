import { describe, expect, it, vi } from 'vitest';
import type { ChatActivityEntry } from './activity-shared';
import {
  chatActivityPath,
  filterAndSortChatActivity,
  type ChatActivitySortKey,
} from './activity-controls';

describe('chatActivityPath', () => {
  it('adds or swaps the selected member, keeping a locale prefix', () => {
    expect(chatActivityPath('/channels/chat', 'hinano')).toBe('/channels/chat/hinano');
    expect(chatActivityPath('/channels/chat/', 'hinano')).toBe('/channels/chat/hinano');
    expect(chatActivityPath('/en/channels/chat/beni', 'hinano')).toBe('/en/channels/chat/hinano');
    expect(chatActivityPath('/ja/channels/chat', 'a b')).toBe('/ja/channels/chat/a%20b');
  });
});

const entries: ChatActivityEntry[] = [
  entry('recent', 'Recent Member', 2, 1),
  entry('popular', 'Popular Member', 20, 4),
  entry('alpha', 'Alpha Member', 2, 2),
];
const collator = new Intl.Collator('en');

describe('filterAndSortChatActivity', () => {
  it('preserves the server-provided order for latest activity', () => {
    expect(slugs(filterEntries('', 'recent'))).toEqual(['recent', 'popular', 'alpha']);
  });

  it('sorts by message volume and uses stream count as the first tie-breaker', () => {
    expect(slugs(filterEntries('', 'messages'))).toEqual(['popular', 'alpha', 'recent']);
  });

  it('sorts names with the active locale collator', () => {
    expect(slugs(filterEntries('', 'name'))).toEqual(['alpha', 'popular', 'recent']);
  });

  it('searches display names and handles, including a leading @', () => {
    expect(slugs(filterEntries('member', 'recent'))).toEqual(['recent', 'popular', 'alpha']);
    expect(slugs(filterEntries('@popular', 'recent'))).toEqual(['popular']);
  });

  // Sentry JAVASCRIPT-NEXTJS-13: some Android WebViews throw from `normalize`.
  it('still searches when String.prototype.normalize throws', () => {
    const normalize = vi.spyOn(String.prototype, 'normalize').mockImplementation(() => {
      throw new TypeError('Internal error. Icu error.');
    });
    try {
      expect(slugs(filterEntries('POPULAR', 'recent'))).toEqual(['popular']);
      expect(normalize).toHaveBeenCalled();
    } finally {
      normalize.mockRestore();
    }
  });
});

function filterEntries(search: string, sort: ChatActivitySortKey) {
  return filterAndSortChatActivity(entries, search, sort, collator);
}

function slugs(rows: ChatActivityEntry[]) {
  return rows.map((row) => row.slug);
}

function entry(
  slug: string,
  displayName: string,
  messageCount: number,
  streamCount: number,
): ChatActivityEntry {
  return {
    channelId: `${slug}-id`,
    slug,
    displayName,
    avatarUrl: null,
    messageCount,
    streamCount,
  };
}
