import { formatMinutesLabel } from '@/components/console/localized-format';
import { localeToHtmlLang, translate, type Locale, type TranslationKey } from './i18n';

/**
 * Search-snippet descriptions for channel and watch pages.
 *
 * Built only from rows the page already loaded, so they add no reads. Each
 * page gets a description of its own: before this, a channel's snippet was
 * its raw YouTube bio and every video's was just the channel name, so all of
 * a member's videos shared one snippet.
 *
 * Only `<meta name="description">` uses these. Watch pages keep the channel
 * name as og:description on purpose (see the comment in the watch route).
 */

/** Search engines truncate around here; past it the snippet is cut mid-word. */
const MAX_DESCRIPTION_LENGTH = 160;

// Stream schedules are announced in JST, and a date-only snippet would
// otherwise depend on the Worker's UTC clock.
const SCHEDULE_TIME_ZONE = 'Asia/Tokyo';

const BRANCH_LABELS: Record<string, string> = { JP: 'ぶいすぽっ！', EN: 'VSPO! EN' };

function listSeparator(locale: Locale): string {
  return locale === 'en' ? ', ' : '、';
}

/** CJK sentences end in 。 and follow on directly; a space there reads as an error. */
function joinSentences(locale: Locale, first: string, second: string): string {
  return locale === 'en' ? `${first} ${second}` : `${first}${second}`;
}

export function channelMetaDescription(
  locale: Locale,
  ch: { displayName: string; country: string | null; signatureGames: string[] | null },
): string {
  const branch = ch.country ? BRANCH_LABELS[ch.country] : undefined;
  const base = branch
    ? translate(locale, 'channel.metaDescriptionMember', { name: ch.displayName, branch })
    : translate(locale, 'channel.metaDescription', { name: ch.displayName });
  const games = (Array.isArray(ch.signatureGames) ? ch.signatureGames : []).filter(Boolean).slice(0, 3);
  if (games.length === 0) return base;
  const withGames = joinSentences(
    locale,
    base,
    translate(locale, 'channel.metaGames', { games: games.join(listSeparator(locale)) }),
  );
  return withGames.length <= MAX_DESCRIPTION_LENGTH ? withGames : base;
}

type DatedStream = {
  status: 'scheduled' | 'live' | 'ended';
  scheduledStartAt: Date | null;
  actualStartAt: Date | null;
  actualEndAt: Date | null;
  channel: { displayName: string };
  game: { label: string } | null;
};

function formatDate(locale: Locale, date: Date, withTime: boolean): string {
  const text = new Intl.DateTimeFormat(localeToHtmlLang(locale), {
    timeZone: SCHEDULE_TIME_ZONE,
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    ...(withTime ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } : {}),
  }).format(date);
  return withTime ? `${text} JST` : text;
}

/** Cache layers can hand back ISO strings where the type says Date. */
function toDate(value: Date | string | null): Date | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function watchMetaDescription(locale: Locale, s: DatedStream): string {
  const channel = s.channel.displayName;
  const scheduled = toDate(s.scheduledStartAt);
  const started = toDate(s.actualStartAt);
  const ended = toDate(s.actualEndAt);
  let key: TranslationKey;
  let date: Date | null;
  let duration: string | undefined;
  if (s.status === 'scheduled') {
    key = 'watch.metaScheduled';
    date = scheduled;
  } else if (s.status === 'live') {
    key = 'watch.metaLive';
    date = started ?? scheduled;
  } else {
    date = started ?? scheduled ?? ended;
    const minutes = started && ended ? (ended.getTime() - started.getTime()) / 60_000 : 0;
    if (minutes >= 1) {
      key = 'watch.metaEnded';
      duration = formatMinutesLabel((k, v) => translate(locale, k, v), minutes);
    } else {
      key = 'watch.metaEndedNoDuration';
    }
  }
  if (!date) return channel;
  const sentence = translate(locale, key, {
    channel,
    date: formatDate(locale, date, s.status === 'scheduled'),
    duration: duration ?? '',
  });
  if (!s.game?.label) return sentence;
  const withCategory = joinSentences(locale, sentence, translate(locale, 'watch.metaCategory', { category: s.game.label }));
  return withCategory.length <= MAX_DESCRIPTION_LENGTH ? withCategory : sentence;
}

export function clipMetaDescription(
  locale: Locale,
  clip: { clipChannel: { displayName: string | null }; talents?: Array<{ displayName: string }> },
): string | undefined {
  const clipper = clip.clipChannel.displayName;
  if (!clipper) return undefined;
  const talents = (clip.talents ?? []).map((t) => t.displayName).filter(Boolean).slice(0, 5);
  if (talents.length === 0) return translate(locale, 'watch.metaClip', { clipper });
  const withTalents = translate(locale, 'watch.metaClipTalents', {
    clipper,
    talents: talents.join(listSeparator(locale)),
  });
  return withTalents.length <= MAX_DESCRIPTION_LENGTH ? withTalents : translate(locale, 'watch.metaClip', { clipper });
}
