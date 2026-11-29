// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ANON_FOLLOWS_CHANGE_EVENT,
  ANON_FOLLOWS_STORAGE_KEY,
  MAX_ANON_FOLLOWS,
  clearAnonFollows,
  readAnonFollows,
  removeAnonFollows,
  toggleAnonFollow,
  writeAnonFollows,
} from './anon-follows';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/**
 * Failure modes & expected outcomes for anonymous follows (`ts-anon-follows`):
 * 1. Corrupt JSON or non-UUID entries in localStorage must be filtered out safely without throwing.
 * 2. Follow/unfollow intents must be idempotent, deduplicated, and capped at `MAX_ANON_FOLLOWS`.
 * 3. Mutations dispatch `ANON_FOLLOWS_CHANGE_EVENT` so sibling islands (Home cards, Watch, Favorites) stay in sync.
 * 4. `clearAnonFollows` wipes storage entirely.
 * 5. `removeAnonFollows` drops only the ids saved to the account at onboarding;
 *    follows that were not imported (over the 12 cap, unticked, or not offered)
 *    must stay on the device.
 */
describe('anon-follows localStorage store', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('filters corrupt JSON and non-UUID entries safely', () => {
    localStorage.setItem(ANON_FOLLOWS_STORAGE_KEY, '{not-json');
    expect(readAnonFollows()).toEqual([]);

    localStorage.setItem(
      ANON_FOLLOWS_STORAGE_KEY,
      JSON.stringify([uuid(1), 'not-a-uuid', 123, uuid(1), uuid(2)]),
    );
    expect(readAnonFollows()).toEqual([uuid(1), uuid(2)]);
  });

  it('supports idempotent follow/unfollow toggles and dispatches change events', () => {
    const listener = vi.fn();
    window.addEventListener(ANON_FOLLOWS_CHANGE_EVENT, listener);

    expect(toggleAnonFollow(uuid(1), 'follow')).toEqual({ favorited: true, ids: [uuid(1)] });
    expect(toggleAnonFollow(uuid(1), 'follow')).toEqual({ favorited: true, ids: [uuid(1)] });
    expect(toggleAnonFollow(uuid(2), 'follow')).toEqual({ favorited: true, ids: [uuid(1), uuid(2)] });
    expect(toggleAnonFollow(uuid(1), 'unfollow')).toEqual({ favorited: false, ids: [uuid(2)] });
    expect(toggleAnonFollow('bad-id', 'follow')).toEqual({ favorited: false, ids: [uuid(2)] });

    expect(readAnonFollows()).toEqual([uuid(2)]);
    expect(listener).toHaveBeenCalled();

    clearAnonFollows();
    expect(readAnonFollows()).toEqual([]);
    expect(localStorage.getItem(ANON_FOLLOWS_STORAGE_KEY)).toBeNull();
    window.removeEventListener(ANON_FOLLOWS_CHANGE_EVENT, listener);
  });

  it('enforces MAX_ANON_FOLLOWS ceiling', () => {
    const many = Array.from({ length: MAX_ANON_FOLLOWS + 20 }, (_, i) => uuid(i + 1));
    const saved = writeAnonFollows(many);
    expect(saved).toHaveLength(MAX_ANON_FOLLOWS);
    expect(readAnonFollows()).toHaveLength(MAX_ANON_FOLLOWS);
  });

  it('removeAnonFollows drops only the given ids and keeps the rest', () => {
    writeAnonFollows([uuid(1), uuid(2), uuid(3), uuid(4)]);
    const listener = vi.fn();
    window.addEventListener(ANON_FOLLOWS_CHANGE_EVENT, listener);

    expect(removeAnonFollows([uuid(2), uuid(4), uuid(99)])).toEqual([uuid(1), uuid(3)]);
    expect(readAnonFollows()).toEqual([uuid(1), uuid(3)]);
    expect(listener).toHaveBeenCalledTimes(1);

    expect(removeAnonFollows([uuid(1), uuid(3)])).toEqual([]);
    expect(localStorage.getItem(ANON_FOLLOWS_STORAGE_KEY)).toBeNull();
    window.removeEventListener(ANON_FOLLOWS_CHANGE_EVENT, listener);
  });
});
