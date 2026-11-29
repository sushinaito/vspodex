import { z } from 'zod';
import { NEWS_KINDS, NEWS_LOCALES, type NewsKind, type NewsText } from './kinds';

/**
 * Server-side gate for everything the news routine sends. The routine reads
 * X, so its input is untrusted: every field is bounded, text is plain, links
 * are X posts (plus one official store, event or ticket page, and one stream),
 * and members resolve against the roster or are dropped.
 */

/** Accounts that speak for VSPO besides the members' own. */
export const OFFICIAL_ACCOUNTS = ['Vspo77', 'VSPO_EN'];

/** `ja` is the member's Japanese name for the wording review; tests may leave it out. */
export type PublishRoster = { slug: string; names: string[]; xHandles: string[]; ja?: string }[];

/** Lower-cased handles whose posts count as official: VSPO's accounts and every member's own. */
export function officialHandles(roster: PublishRoster): Set<string> {
  return new Set([...OFFICIAL_ACCOUNTS, ...roster.flatMap((m) => m.xHandles)].map((h) => h.toLowerCase()));
}

export interface PublishSource {
  statusId: string;
  handle: string;
  /** From the post ID (X snowflake), never from the caller. */
  postedAt: string;
  official: boolean;
}

/** Fields an update may remove explicitly; an omitted or null field keeps the stored value. */
export const CLEARABLE = ['starts_at', 'ends_at', 'image_url', 'stream_url', 'link_url', 'members'] as const;
export type Clearable = (typeof CLEARABLE)[number];

/** A new source post may be at most this old; an item that already cites an older post may still name it. */
export const NEW_SOURCE_MAX_AGE_DAYS = 30;

export interface PublishValue {
  /** `x-` + the oldest source's post ID: a re-post of the same news finds the same row. */
  id: string;
  kind: NewsKind;
  importance: 1 | 2 | 3;
  title: NewsText;
  summary: NewsText;
  members: string[];
  unknownMembers: string[];
  startsAt: string | null;
  endsAt: string | null;
  imageUrl: string | null;
  /**
   * The X post a related picture comes from, for a post with none of its own (the caller found it). The
   * writer reads that post itself and keeps the picture only if the post holds it and is by a trusted author.
   */
  imageFrom: { statusId: string; handle: string } | null;
  /**
   * The stream the post names: `youtube:<id>` or `twitch:<video id>`, which VspoDex plays, or a stream it only
   * links out to: `twitcasting:<user>[/movie/<id>]`, `niconico:lv<id>` or `twitch-channel:<login>`.
   */
  streamRef: string | null;
  /** The official store, event or ticket page the post links to, without query or fragment; its preview image becomes the tile's. */
  linkUrl: string | null;
  /** Stored fields to remove on update, sorted. */
  clear: Clearable[];
  sources: PublishSource[];
}

export type PublishResult = { ok: true; value: PublishValue } | { ok: false; errors: string[] };

const DAY = 86_400_000;
const TWITTER_EPOCH = 1288834974657n;
/** An X post URL: [, handle, status ID]. The handle is the caller's claim; oEmbed names the real author. */
export const POST_URL = /^https:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/status\/(\d{15,20})(?:[/?#][^\s]*)?$/;
const IMAGE_URL = /^https:\/\/pbs\.twimg\.com\/(?:media|amplify_video_thumb|ext_tw_video_thumb|tweet_video_thumb)\/[A-Za-z0-9_\-/.]+(?:\?[A-Za-z0-9=&_.-]*)?$/;
const YOUTUBE_URL = /^https:\/\/(?:(?:www\.|m\.)?youtube\.com\/(?:watch\?(?:[^#\s]*&)?v=|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})(?:[?&#][^\s]*)?$/;
const TWITCH_VIDEO_URL = /^https:\/\/(?:www\.|m\.)?twitch\.tv\/videos\/(\d{5,15})(?:[?#][^\s]*)?$/;
// Streams VspoDex does not play, announced before any VOD (Grok survey, 2026-10-09): the page links out.
// A TwitCasting caster (a Twitter-style ID, or one with a c:/f:/g:/ig: login prefix) or one of their movies.
const TWITCASTING_URL = /^https:\/\/(?:www\.)?twitcasting\.tv\/((?:(?:c|f|g|ig):)?[A-Za-z0-9_]{1,40})(?:\/movie\/(\d{1,15}))?\/?(?:[?#][^\s]*)?$/;
const NICONICO_LIVE_URL = /^https:\/\/(?:(?:sp\.)?live\.nicovideo\.jp\/watch|nico\.ms)\/(lv\d{1,12})(?:[?#][^\s]*)?$/;
// Older logins can be shorter than today's four-character minimum (twitch.tv/xqc).
const TWITCH_CHANNEL_URL = /^https:\/\/(?:www\.|m\.)?twitch\.tv\/([A-Za-z0-9][A-Za-z0-9_]{0,24})\/?(?:[?#][^\s]*)?$/;
/** Twitch's own pages at a channel-shaped path. */
const TWITCH_RESERVED = new Set(['activate', 'bits', 'broadcast', 'creatorcamp', 'directory', 'downloads', 'drops', 'following', 'friends',
  'inventory', 'jobs', 'login', 'logout', 'messages', 'moderator', 'p', 'payments', 'popout', 'prime', 'privacy', 'redeem', 'search', 'settings',
  'signup', 'store', 'subscriptions', 'team', 'turbo', 'user', 'videos', 'wallet']);

/** A Twitch channel's canonical (lower-case) login, or null for anything else, Twitch's own pages included. */
export function twitchChannelLogin(login: string): string | null {
  const lower = login.toLowerCase();
  return /^[a-z0-9][a-z0-9_]{0,24}$/.test(lower) && !TWITCH_RESERVED.has(lower) ? lower : null;
}
const ISO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-](\d{2}):(\d{2}))$/;
const MARKUP = /<\s*\/?\s*[a-z!]|https?:\/\/|www\./i;
/**
 * The official sites a post may link to: the store, event details and tickets (Grok survey, 2026-10-09: at
 * least 44 offline-event posts). The page shows each one's preview image from its own image host only.
 */
export const LINK_HOSTS = ['store.vspo.jp', 'event.vspo.jp', 'vspo.zaiko.io'] as const;
export type LinkHost = (typeof LINK_HOSTS)[number];
const LINK_URL = /^https:\/\/(store\.vspo\.jp|event\.vspo\.jp|vspo\.zaiko\.io)(\/[A-Za-z0-9\-._~%/]*)(?:[?#]\S*)?$/;

const text = z.record(z.string(), z.string());
const input = z
  .object({
    kind: z.string(),
    importance: z.number(),
    title: text,
    summary: text,
    members: z.array(z.string().max(60)).max(12).optional(),
    starts_at: z.string().max(40).nullable().optional(),
    ends_at: z.string().max(40).nullable().optional(),
    sources: z.array(z.union([z.string().max(300), z.object({ url: z.string().max(300) }).passthrough()])).max(8),
    image_url: z.string().max(300).nullable().optional(),
    image_from: z.string().max(300).nullable().optional(),
    stream_url: z.string().max(300).nullable().optional(),
    link_url: z.string().max(300).nullable().optional(),
    clear: z.array(z.enum(CLEARABLE)).max(CLEARABLE.length).optional(),
  })
  .strict();

/** The UTC second an X post was created, from its ID. */
export function snowflakeTime(id: string): string {
  return new Date(Number((BigInt(id) >> 22n) + TWITTER_EPOCH)).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Plain, bounded text per known locale; problems are added to `errors`. Also checks Gemini's reviewed wording. */
export function cleanNewsText(map: Record<string, string>, field: 'title' | 'summary', max: number, errors: string[]): NewsText {
  const out: NewsText = {};
  for (const [locale, raw] of Object.entries(map)) {
    if (!(NEWS_LOCALES as readonly string[]).includes(locale)) {
      errors.push(`${field}: unknown locale ${JSON.stringify(locale.slice(0, 12))}`);
      continue;
    }
    const value = raw.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\ufeff]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!value) continue;
    if (MARKUP.test(value)) errors.push(`${field}.${locale}: plain text only (no HTML or links)`);
    else if ([...value].length > max) errors.push(`${field}.${locale}: at most ${max} characters`);
    else out[locale as keyof NewsText] = value;
  }
  return out;
}

const daysIn = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();

function instant(value: string | null | undefined, field: string, now: Date, errors: string[]): string | null {
  if (value === null || value === undefined || value === '') return null;
  const match = ISO.exec(value);
  const ms = Date.parse(value);
  if (!match || !Number.isFinite(ms)) {
    errors.push(`${field}: ISO 8601 with a time and offset`);
    return null;
  }
  // Date.parse rolls impossible fields over (Feb 30 → Mar 2, 24:00 → the next day).
  const [y, mo, d, h, mi, sec = 0, oh = 0, om = 0] = match.slice(1).map((part) => (part === undefined ? undefined : Number(part))) as number[];
  if (mo! < 1 || mo! > 12 || d! < 1 || d! > daysIn(y!, mo!) || h! > 23 || mi! > 59 || sec > 59 || oh > 14 || om > 59) {
    errors.push(`${field}: not a real date and time`);
    return null;
  }
  if (ms < now.getTime() - 120 * DAY || ms > now.getTime() + 400 * DAY) {
    errors.push(`${field}: out of range`);
    return null;
  }
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function parsePublish(raw: unknown, ctx: { now: Date; roster: PublishRoster }): PublishResult {
  const parsed = input.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, errors: parsed.error.issues.slice(0, 6).map((i) => `${i.path.join('.') || 'input'}: ${i.message}`) };
  }
  const data = parsed.data;
  const errors: string[] = [];
  const now = ctx.now;

  const kind = (NEWS_KINDS as readonly string[]).includes(data.kind) ? (data.kind as NewsKind) : null;
  if (!kind) errors.push('kind: invalid');
  const importance = [1, 2, 3].includes(data.importance) ? (data.importance as 1 | 2 | 3) : null;
  if (!importance) errors.push('importance: 1, 2 or 3');

  const title = cleanNewsText(data.title, 'title', 80, errors);
  if (!title.ja && !title.en) errors.push('title: needs ja or en');
  const summary = cleanNewsText(data.summary, 'summary', 280, errors);
  if (Object.keys(summary).length === 0) errors.push('summary: needs at least one locale');

  const startsAt = instant(data.starts_at, 'starts_at', now, errors);
  const endsAt = instant(data.ends_at, 'ends_at', now, errors);
  if (startsAt && endsAt && endsAt < startsAt) errors.push('ends_at: before starts_at');

  const official = officialHandles(ctx.roster);
  const sources: PublishSource[] = [];
  const seen = new Set<string>();
  if (data.sources.length === 0) errors.push('sources: 1 to 4 X posts');
  data.sources.forEach((entry, i) => {
    const url = typeof entry === 'string' ? entry : entry.url;
    const match = POST_URL.exec(url.trim());
    if (!match) {
      errors.push(`sources[${i}]: not an X post URL`);
      return;
    }
    const [, handle, statusId] = match as unknown as [string, string, string];
    if (seen.has(statusId)) return;
    seen.add(statusId);
    const postedAt = snowflakeTime(statusId);
    const ms = Date.parse(postedAt);
    // How old a new post may be depends on whether an item already cites it; the writer decides.
    if (ms > now.getTime() + 5 * 60_000) errors.push(`sources[${i}]: post time is in the future`);
    else if (ms < now.getTime() - 400 * DAY) errors.push(`sources[${i}]: post is older than 400 days`);
    else sources.push({ statusId, handle, postedAt, official: official.has(handle.toLowerCase()) });
  });
  if (sources.length > 4) errors.push('sources: 1 to 4 X posts');
  sources.sort((a, b) => a.postedAt.localeCompare(b.postedAt) || a.statusId.localeCompare(b.statusId));
  if (importance === 3 && !sources.some((s) => s.official)) errors.push('importance 3 needs an official VSPO or member source');

  const imageUrl = data.image_url ? data.image_url.trim() : null;
  if (imageUrl && !IMAGE_URL.test(imageUrl)) errors.push('image_url: pbs.twimg.com media only');
  let imageFrom: PublishValue['imageFrom'] = null;
  if (data.image_from) {
    const match = POST_URL.exec(data.image_from.trim());
    if (!match) errors.push('image_from: not an X post URL');
    else if (Date.parse(snowflakeTime(match[2]!)) > now.getTime() + 5 * 60_000) errors.push('image_from: post time is in the future');
    else imageFrom = { statusId: match[2]!, handle: match[1]! };
  }

  let streamRef: string | null = null;
  if (data.stream_url) {
    const url = data.stream_url.trim();
    const youtube = YOUTUBE_URL.exec(url);
    const twitch = TWITCH_VIDEO_URL.exec(url);
    const cast = TWITCASTING_URL.exec(url);
    const nico = NICONICO_LIVE_URL.exec(url);
    const channel = TWITCH_CHANNEL_URL.exec(url);
    if (youtube) streamRef = `youtube:${youtube[1]}`;
    else if (twitch) streamRef = `twitch:${twitch[1]}`;
    else if (cast) streamRef = `twitcasting:${cast[1]}${cast[2] ? `/movie/${cast[2]}` : ''}`;
    else if (nico) streamRef = `niconico:${nico[1]}`;
    // Twitch logins are case-insensitive; the canonical one is lower case.
    else if (channel && twitchChannelLogin(channel[1]!)) streamRef = `twitch-channel:${twitchChannelLogin(channel[1]!)}`;
    else errors.push('stream_url: one YouTube or Twitch video, Twitch channel, TwitCasting or niconico live URL');
  }

  let linkUrl: string | null = null;
  if (data.link_url) {
    // Exactly one of the official hosts (no port or credentials) and a plain path; the query and fragment are dropped.
    const match = LINK_URL.exec(data.link_url.trim());
    if (match) linkUrl = `https://${match[1]}${match[2]}`;
    else errors.push(`link_url: a ${LINK_HOSTS.slice(0, -1).join(', ')} or ${LINK_HOSTS.at(-1)} page only`);
  }

  const members: string[] = [];
  const unknownMembers: string[] = [];
  const fold = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[\s・·_-]+/g, '');
  for (const name of data.members ?? []) {
    const key = fold(name);
    const hit = ctx.roster.find((m) => fold(m.slug) === key || m.names.some((n) => fold(n) === key));
    if (!hit) unknownMembers.push(name.trim().slice(0, 40));
    else if (!members.includes(hit.slug)) members.push(hit.slug);
  }

  const clear = [...new Set(data.clear ?? [])].sort();
  const sent: Record<Clearable, boolean> = {
    starts_at: !!startsAt, ends_at: !!endsAt, image_url: !!imageUrl || !!imageFrom, stream_url: !!streamRef, link_url: !!linkUrl,
    members: (data.members ?? []).length > 0,
  };
  for (const field of clear) if (sent[field]) errors.push(`clear: ${field} also has a value`);

  if (errors.length || !kind || !importance) return { ok: false, errors: [...new Set(errors)] };
  return {
    ok: true,
    value: {
      id: `x-${sources[0]!.statusId}`,
      kind,
      importance,
      title,
      summary,
      members,
      unknownMembers,
      startsAt,
      endsAt,
      imageUrl,
      imageFrom,
      streamRef,
      linkUrl,
      clear,
      sources,
    },
  };
}
