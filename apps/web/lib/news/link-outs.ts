import { LINK_HOSTS, twitchChannelLogin, type LinkHost } from './publish';

/**
 * Where a news tile and the featured tile link out to, beside their own link
 * (the X post, or a VspoDex watch page): a stream on a site VspoDex does not
 * play, and the official store, event or ticket page the post links to. These
 * are plain links that leave the site; nothing is embedded and nothing goes to
 * /watch. Each one is rebuilt from the stored value on its site's canonical
 * host, so a malformed row renders nothing rather than an arbitrary link.
 */

export type OutSite = 'twitcasting' | 'niconico' | 'twitch' | 'store' | 'event' | 'tickets';

export interface LinkOut {
  href: string;
  site: OutSite;
}

const TWITCASTING = /^twitcasting:((?:(?:c|f|g|ig):)?[A-Za-z0-9_]{1,40})(\/movie\/\d{1,15})?$/;
const NICONICO = /^niconico:(lv\d{1,12})$/;
const TWITCH_CHANNEL = /^twitch-channel:([a-z0-9_]+)$/;

/** The site a link-out stream reference (lib/news/publish.ts) is watched on, or null for any other reference. */
export function streamOut(ref: string): LinkOut | null {
  const cast = TWITCASTING.exec(ref);
  if (cast) return { href: `https://twitcasting.tv/${cast[1]}${cast[2] ?? ''}`, site: 'twitcasting' };
  const nico = NICONICO.exec(ref);
  if (nico) return { href: `https://live.nicovideo.jp/watch/${nico[1]}`, site: 'niconico' };
  // The parser's own rule, so a stored reference to one of Twitch's own pages renders nothing.
  const channel = TWITCH_CHANNEL.exec(ref);
  const login = channel && twitchChannelLogin(channel[1]!);
  if (login && login === channel[1]) return { href: `https://www.twitch.tv/${login}`, site: 'twitch' };
  return null;
}

const PAGE_SITES: Record<LinkHost, OutSite> = { 'store.vspo.jp': 'store', 'event.vspo.jp': 'event', 'vspo.zaiko.io': 'tickets' };

/** The official page a stored link_url names, or null for any other URL. */
export function pageOut(url: string): LinkOut | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const host = (LINK_HOSTS as readonly string[]).includes(parsed.hostname) ? (parsed.hostname as LinkHost) : null;
  if (!host || parsed.protocol !== 'https:' || parsed.port || parsed.username || parsed.password) return null;
  return { href: `https://${host}${parsed.pathname}`, site: PAGE_SITES[host] };
}

/** An item's link-outs: its stream on another site first, then its official page. */
export function linkOuts(item: { streamRef?: string | null; linkUrl?: string | null }): LinkOut[] {
  return [item.streamRef ? streamOut(item.streamRef) : null, item.linkUrl ? pageOut(item.linkUrl) : null].filter((o): o is LinkOut => !!o);
}
