'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { pickLocalizedText, translate, type Locale } from '@/lib/i18n';
import { avatarAt } from '@/lib/img';
import { formatViewerCount } from '@/lib/utils';
import {
  SECONDARY_LIMIT,
  encodeMvParam,
  type MvSelectionItem,
} from '@/lib/multi-view';
import {
  buildMultiViewShareUrl,
  streamToMvLink,
  type MvHashItem,
} from '@/lib/multi-view-hash';
import { copyTextWithFallback } from '@/lib/share';
import {
  MultiViewPicker,
  type MultiViewPickerLabels,
  type PickerCandidate,
} from '@/components/multi-view-picker';
import { EventLiveIcon } from '@/components/event-live-icon';
import type { OngoingEventMultiView } from '@/lib/events/ongoing';

/**
 * Faces in the stack. Below the desktop breakpoint the row loses its
 * description and has roughly 340px to fit mark + title + count + faces +
 * CTA, so CSS sheds every face past the third there. That is safe to do in
 * CSS because the `+N` overflow — the one number that depends on how many
 * faces show — is hidden at the same breakpoint.
 *
 * Both layouts are in the server HTML and switched by media query, not by a
 * `matchMedia` check after hydration: that swapped the CTA from the phone
 * link to the desktop button after load, shifting the row and sending an
 * early click to the wrong target.
 */
const MAX_BANNER_AVATARS = 6;
const DESKTOP_MEDIA_QUERY = '(min-width: 1024px)';

/**
 * Trailing arrow on the row's CTA. The CTA is a text link rather than a
 * filled button — the row carries no frame of its own, so a filled pill
 * would be the only heavy shape on the strip — and the arrow is what keeps
 * it reading as an action instead of as more copy.
 */
function CtaArrow() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M5 12h13" />
      <path d="M12 5l7 7-7 7" />
    </svg>
  );
}

/**
 * Home-page "watch together" banner: one row per ongoing event (an event
 * with ≥2 member channels live right now), with a CTA that opens the
 * multi-view picker. The picker builds a `?mv=` deep link and navigates to
 * the chosen main POV's watch page, where `<MultiViewSurface>` mounts the
 * selection immediately.
 *
 * Server-rendered by `_ongoing-event-rail.tsx` with the full candidate
 * sets embedded, so opening the picker costs zero requests. Multi-view is
 * desktop-only; below the breakpoint the banner still announces the event
 * but the CTA renders a plain link to the top POV instead.
 */
export function OngoingEventBanner({
  events,
  locale,
}: {
  events: OngoingEventMultiView[];
  locale: Locale;
}) {
  const [pickerEvent, setPickerEvent] = useState<OngoingEventMultiView | null>(null);
  // Only gates the picker (multi-view is desktop-only), so shrinking the
  // window below the breakpoint closes it. Layout never reads this.
  const [isDesktop, setIsDesktop] = useState(false);
  useEffect(() => {
    const mql = window.matchMedia(DESKTOP_MEDIA_QUERY);
    const onChange = (e: MediaQueryListEvent | MediaQueryList) => setIsDesktop(e.matches);
    onChange(mql);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, []);

  if (events.length === 0) return null;
  const t = (key: Parameters<typeof translate>[1], values?: Parameters<typeof translate>[2]) =>
    translate(locale, key, values);

  return (
    <div className="ts-event-live-rail">
      {events.map((ev) => {
        const shown = ev.roster.slice(0, MAX_BANNER_AVATARS);
        const overflow = ev.roster.length + ev.externals.length - shown.length;
        const topPov = ev.roster[0]!;
        const description = pickLocalizedText(ev.description, locale);
        return (
          <section key={ev.eventId} className="ts-event-live-banner">
            <EventLiveIcon />
            <div className="ts-event-live-banner__text" title={description ?? undefined}>
              <span className="ts-event-live-banner__title">{ev.title}</span>
              <span className="ts-event-live-banner__count">
                {t('event.liveNowCount', { count: ev.roster.length + ev.externals.length })}
              </span>
              {description && (
                <span className="ts-event-live-banner__desc">{description}</span>
              )}
            </div>
            <div className="ts-event-live-banner__avatars" aria-hidden>
              {shown.map((r) => {
                const src = avatarAt(r.channel.avatarUrl, 64);
                return src ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    key={r.id}
                    src={src}
                    alt=""
                    width={28}
                    height={28}
                    loading="lazy"
                    referrerPolicy="no-referrer"
                  />
                ) : (
                  <span key={r.id} className="ts-event-live-banner__avatar-fallback">
                    {r.channel.displayName.slice(0, 1)}
                  </span>
                );
              })}
              {overflow > 0 && (
                <span className="ts-event-live-banner__overflow">+{overflow}</span>
              )}
            </div>
            <button
              type="button"
              className="ts-event-live-banner__cta ts-event-live-banner__cta--desktop"
              onClick={() => setPickerEvent(ev)}
            >
              {t('event.watchTogether')}
              <CtaArrow />
            </button>
            <a
              className="ts-event-live-banner__cta ts-event-live-banner__cta--mobile"
              href={`/watch/${topPov.platform}/${topPov.platformVideoId}`}
            >
              {t('event.watchTopPov')}
              <CtaArrow />
            </a>
          </section>
        );
      })}
      {pickerEvent && isDesktop && (
        <EventMultiViewPicker
          event={pickerEvent}
          locale={locale}
          onClose={() => setPickerEvent(null)}
        />
      )}
    </div>
  );
}

/**
 * The build-your-multi-view modal — the shared {@link MultiViewPicker},
 * scoped to ONE event's participants. Confirming encodes the layout into a
 * `?mv=` link and navigates to the main window's watch page, where
 * `<MultiViewSurface>` mounts it immediately.
 *
 * Slot 0 is the main window, and it decides which page opens. Any stream
 * may hold it, guests included: an external's temp page mounts the same
 * `PlayerSurface` and resolves the same link (see `selectMvActivation`).
 * A chat tile may not — chat is not a page we can navigate to.
 */
function EventMultiViewPicker({
  event,
  locale,
  onClose,
}: {
  event: OngoingEventMultiView;
  locale: Locale;
  onClose: () => void;
}) {
  const router = useRouter();
  const t = (key: Parameters<typeof translate>[1], values?: Parameters<typeof translate>[2]) =>
    translate(locale, key, values);

  const candidates = useMemo<PickerCandidate[]>(
    () => [
      ...event.roster.map((r) => ({
        id: r.id,
        displayName: r.channel.displayName,
        avatarUrl: r.channel.avatarUrl,
        title: r.title,
        thumbnailUrl: r.thumbnailUrl,
        concurrentViewers: r.concurrentViewers,
        isExternal: false,
      })),
      ...event.externals.map((x) => ({
        id: x.streamId,
        displayName: x.displayName,
        avatarUrl: x.avatarUrl,
        title: x.title,
        thumbnailUrl: x.thumbnailUrl,
        concurrentViewers: null,
        isExternal: true,
      })),
    ],
    [event],
  );
  const byId = useMemo(() => new Map(candidates.map((c) => [c.id, c])), [candidates]);

  const limit = SECONDARY_LIMIT + 1;
  // Default: the top-viewers roster POV is the main window, and everyone
  // else comes in as a screen until the budget is spent.
  const [tiles, setTiles] = useState<MvSelectionItem[]>(() =>
    candidates.slice(0, limit).map((c) => ({ kind: 'stream' as const, candidateId: c.id })),
  );
  const [linkCopied, setLinkCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const streamMetaById = useMemo(
    () =>
      new Map([
        ...event.roster.map(
          (r) =>
            [
              r.id,
              {
                id: r.id,
                platform: r.platform,
                videoId: r.platformVideoId,
                channelHandle: r.channel.platformHandle,
              },
            ] as const,
        ),
        ...event.externals.map(
          (x) =>
            [
              x.streamId,
              {
                id: x.streamId,
                platform: x.platform,
                videoId: x.platformVideoId,
                channelHandle: x.channelHandle,
              },
            ] as const,
        ),
      ]),
    [event],
  );

  const lead = tiles[0];
  const leadCandidate = lead ? byId.get(lead.candidateId) : undefined;
  const leadStream =
    lead && lead.kind === 'stream' ? streamMetaById.get(lead.candidateId) : undefined;

  const open = () => {
    if (!leadStream) return;
    // Slot 0 is the page we open; the rest ride along as the `?mv=` layout,
    // in slot order, so the board the viewer arranged is the board they get.
    const mv = encodeMvParam({ eventId: event.eventId, items: tiles.slice(1) });
    router.push(`/watch/${leadStream.platform}/${leadStream.videoId}?mv=${encodeURIComponent(mv)}`);
  };

  const copyShareLink = async () => {
    if (!leadStream) return;
    const baseHref = new URL(
      `/watch/${leadStream.platform}/${encodeURIComponent(leadStream.videoId)}`,
      window.location.origin,
    ).toString();
    const hashItems: MvHashItem[] = [];
    for (const item of tiles.slice(1)) {
      const meta = streamMetaById.get(item.candidateId);
      if (!meta) continue;
      const link = streamToMvLink({
        platform: meta.platform,
        platformVideoId: meta.videoId,
        channelHandle: meta.channelHandle,
      });
      if (!link) continue;
      hashItems.push({ kind: item.kind, link });
    }
    const shareUrl = buildMultiViewShareUrl(baseHref, hashItems) ?? baseHref;
    const ok = await copyTextWithFallback(shareUrl, t('watch.copyLinkPrompt'));
    if (ok) {
      setLinkCopied(true);
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setLinkCopied(false), 1600);
    }
  };

  const labels: MultiViewPickerLabels = {
    title: t('event.pickerTitle', { event: event.title }),
    scope: t('mvp.homeScope', { count: candidates.length }),
    boardHeading: t('mvp.boardHeading'),
    boardHint: t('mvp.boardHint'),
    budget: t('mvp.budget', { count: tiles.length, limit }),
    budgetRemaining: t('mvp.budgetRemaining', { count: limit - tiles.length }),
    budgetFull: t('mvp.budgetFull'),
    listHeading: t('mvp.listHome'),
    mainWindow: t('mvp.mainWindow'),
    screen: t('mvp.screen'),
    screenOn: t('mvp.screenOn'),
    chat: t('mvp.chat'),
    chatOn: t('mvp.chatOn'),
    screenNoun: t('mvp.screenNoun'),
    chatNoun: t('mvp.chatNoun'),
    guest: t('mvp.guest'),
    watching: t('mvp.watching'),
    remove: t('mvp.remove'),
    close: t('mvp.close'),
    dragHint: t('mvp.dragHint'),
    promote: t('mvp.promote'),
    promoteBlocked: t('mvp.promoteBlocked'),
    empty: t('mvp.empty'),
    emptyHero: t('mvp.emptyHero'),
    noSources: t('watch.multiViewNoOtherLive'),
    chatUnavailable: t('mvp.chatUnavailable'),
    viewers: (n) => t('watch.viewersShort', { count: formatViewerCount(n, locale) }),
  };

  return (
    <div className="ts-mvp__overlay" role="presentation" onClick={onClose}>
      <div onClick={(e) => e.stopPropagation()} style={{ display: 'contents' }}>
        <MultiViewPicker
          variant="modal"
          labels={labels}
          candidates={candidates}
          tiles={tiles}
          limit={limit}
          canLead={(item) => item.kind === 'stream'}
          canRemove={() => true}
          onChange={setTiles}
          onClose={onClose}
          description={pickLocalizedText(event.description, locale) || null}
          footer={
            <>
              <span className="ts-mvp__foothint">
                {leadCandidate
                  ? t('mvp.openHint', { name: leadCandidate.displayName })
                  : t('mvp.emptyHero')}
              </span>
              <button type="button" className="ts-mvp__cancel" onClick={onClose}>
                {t('event.pickerCancel')}
              </button>
              <button
                type="button"
                className="ts-mvp__cancel"
                disabled={!leadStream || tiles.length < 2}
                onClick={copyShareLink}
              >
                {t(linkCopied ? 'watch.mvLinkCopied' : 'watch.mvCopyLink')}
              </button>
              <button
                type="button"
                className="ts-mvp__go"
                disabled={!leadStream}
                onClick={open}
              >
                {t('mvp.open', { count: tiles.length })}
              </button>
            </>
          }
        />
      </div>
    </div>
  );
}
