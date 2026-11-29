import { describe, expect, it } from 'vitest';
import type { NewsItem } from './model';
import type { RosterMoment } from './roster-calendar';
import { linkWants, pickStreamLinks, refLink, rosterKey, type StreamCandidate } from './stream-links';

const member = (slug: string) => ({ slug, name: { ja: slug, en: slug }, color: null, avatar: null, birthday: null, debutDate: null });
const channelIds = new Map([['toto', 'ch-toto'], ['ren', 'ch-ren'], ['sena', 'ch-sena'], ['beni', 'ch-beni']]);
const item = (patch: Partial<NewsItem>): NewsItem => ({
  id: 'x-1',
  kind: 'stream',
  importance: 2,
  title: { en: 't' },
  summary: { en: 's' },
  members: [{ slug: 'sena', name: 'sena', avatar: null, color: null }],
  startsAt: '2026-09-27T11:00:00Z',
  endsAt: null,
  sources: [],
  imageUrl: null,
  ...patch,
});
const birthday: RosterMoment = { type: 'birthday', at: '2026-10-10T00:00:00+09:00', members: [member('toto')], years: null };
const anniversary: RosterMoment = { type: 'anniversary', at: '2026-10-18T00:00:00+09:00', members: [member('ren')], years: 6 };
const stream = (key: string, title: string, anchor: string, videoId = title.slice(0, 11).padEnd(11, 'x')): StreamCandidate => ({
  key, platform: 'youtube', videoId, title, status: 'ended', anchor,
});

describe('linkWants', () => {
  it('asks for each roster member on the JST day, with a margin for midnight streams', () => {
    expect(linkWants([], [birthday], channelIds)).toEqual([
      { key: rosterKey(birthday), channelId: 'ch-toto', lo: '2026-10-09T12:00:00', hi: '2026-10-10T18:00:00' },
    ]);
  });

  it('asks for stream-like items with members and a start, ±90 minutes', () => {
    expect(linkWants([item({}), item({ id: 'x-2', kind: 'merch' }), item({ id: 'x-3', startsAt: null })], [], channelIds)).toEqual([
      { key: 'item:x-1', channelId: 'ch-sena', lo: '2026-09-27T09:30:00', hi: '2026-09-27T12:30:00' },
    ]);
  });

  it("still asks for an item that names a stream, in case that claim does not check out", () => {
    expect(linkWants([item({ streamRef: 'youtube:qmNvXrykAJs' })], [], channelIds).map((w) => w.key)).toEqual(['item:x-1']);
  });

  // Review round 1 (#1459): a dated TwitCasting, niconico or Twitch-channel announcement took the member's
  // closest unrelated YouTube or Twitch stream within ±90 minutes as its /watch link.
  it('never asks for an item that names a stream on a site VspoDex does not play', () => {
    for (const streamRef of ['twitcasting:toto_kogara', 'niconico:lv348123456', 'twitch-channel:toto_kogara']) {
      expect(linkWants([item({ streamRef })], [], channelIds), streamRef).toEqual([]);
    }
  });

  it('skips members the roster cannot place', () => {
    expect(linkWants([item({ members: [{ slug: 'ghost', name: 'g', avatar: null, color: null }] })], [], channelIds)).toEqual([]);
  });
});

describe('pickStreamLinks', () => {
  it('links a birthday only to a stream whose title says so', () => {
    const links = pickStreamLinks([birthday], [], [
      stream(rosterKey(birthday), '【APEX】ランク', '2026-10-10T03:00:00.000000Z', 'apexapexape'),
      stream(rosterKey(birthday), '【誕生日】小雀とと生誕祭2026', '2026-10-10T11:00:00.000000Z', 'bdaybdaybda'),
    ]);
    expect(links.get(rosterKey(birthday))).toEqual({ href: '/watch/youtube/bdaybdaybda', kind: 'watch' });
  });

  it('links an anniversary to its 周年 stream and leaves the tile alone without one', () => {
    const links = pickStreamLinks([anniversary, birthday], [], [
      stream(rosterKey(anniversary), '6周年記念配信', '2026-10-18T12:00:00.000000Z', 'anniv6anniv'),
      stream(rosterKey(birthday), '雑談', '2026-10-10T12:00:00.000000Z', 'zatsudanzat'),
    ]);
    expect(links.get(rosterKey(anniversary))?.href).toBe('/watch/youtube/anniv6anniv');
    expect(links.has(rosterKey(birthday))).toBe(false);
  });

  it('links a stream item to the closest stream in its window', () => {
    const links = pickStreamLinks([], [item({})], [
      stream('item:x-1', '雑談', '2026-09-27T09:45:00.000000Z', 'earlyearlye'),
      stream('item:x-1', '【新衣装】お披露目', '2026-09-27T11:02:00.000000Z', 'outfitoutfi'),
    ]);
    expect(links.get('item:x-1')).toEqual({ href: '/watch/youtube/outfitoutfi', kind: 'watch' });
  });

  it('never links a link-out stream item to a stream in its window, even if one is offered', () => {
    for (const streamRef of ['twitcasting:toto_kogara', 'niconico:lv348123456', 'twitch-channel:toto_kogara']) {
      const links = pickStreamLinks([], [item({ streamRef })], [stream('item:x-1', '雑談', '2026-09-27T10:30:00.000000Z', 'unrelatedvi')]);
      expect(links.has('item:x-1'), streamRef).toBe(false);
    }
  });

  it('ignores rows for wants it did not ask about', () => {
    expect(pickStreamLinks([], [], [stream('item:x-9', 'a', '2026-09-27T11:00:00.000000Z')]).size).toBe(0);
  });
});

describe('anniversary rows sharing a date', () => {
  it('keeps two debut years apart, so each row links to its own member', () => {
    const sixth: RosterMoment = { type: 'anniversary', at: '2026-10-18T00:00:00+09:00', members: [member('ren')], years: 6 };
    const second: RosterMoment = { type: 'anniversary', at: '2026-10-18T00:00:00+09:00', members: [member('beni')], years: 2 };
    expect(rosterKey(sixth)).not.toBe(rosterKey(second));
    const wants = linkWants([], [sixth, second], channelIds);
    expect(wants.map((w) => [w.key, w.channelId])).toEqual([[rosterKey(sixth), 'ch-ren'], [rosterKey(second), 'ch-beni']]);
    const links = pickStreamLinks([sixth, second], [], [
      stream(rosterKey(sixth), '6周年記念', '2026-10-18T10:00:00.000000Z', 'renrenrenre'),
      stream(rosterKey(second), '2周年記念', '2026-10-18T12:00:00.000000Z', 'benibenibe1'),
    ]);
    expect(links.get(rosterKey(sixth))?.href).toBe('/watch/youtube/renrenrenre');
    expect(links.get(rosterKey(second))?.href).toBe('/watch/youtube/benibenibe1');
  });
});

describe('refLink', () => {
  const stored = new Map([['youtube:qmNvXrykAJs', 'sena'], ['twitch:2581234567', 'toto']]);
  it("opens our watch page only for a stored stream on one of the item's own members' channels", () => {
    expect(refLink('youtube:qmNvXrykAJs', stored, ['sena'])).toEqual({ href: '/watch/youtube/qmNvXrykAJs', kind: 'watch' });
    expect(refLink('twitch:2581234567', stored, ['ren', 'toto'])).toEqual({ href: '/watch/twitch/2581234567', kind: 'watch' });
  });

  it('keeps the verified X post for an unrelated, unknown or malformed video', () => {
    // A genuine official post paired with another member's (or anyone's) video must not redirect the tile.
    expect(refLink('youtube:qmNvXrykAJs', stored, ['toto'])).toBeNull();
    expect(refLink('youtube:qmNvXrykAJs', stored, [])).toBeNull();
    expect(refLink('youtube:unknownvid1', stored, ['sena'])).toBeNull();
    expect(refLink('vimeo:1', stored, ['sena'])).toBeNull();
  });
});
