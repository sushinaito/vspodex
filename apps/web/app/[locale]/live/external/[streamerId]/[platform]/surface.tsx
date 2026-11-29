'use client';
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { LocalTime } from '@/components/local-time';
import { PlayerSurface } from '@/app/[locale]/watch/[platform]/[videoId]/_player-surface';
import { Chat } from '@/app/[locale]/watch/[platform]/[videoId]/_chat';
import { safeExternalHref } from '@/lib/security/external-href';
import { EXTERNAL_LIVE_CHECK_MS } from '@/lib/external-live/timing';
import { translate, type Locale } from '@/lib/i18n';
import {
  externalLiveSnapshotSchema,
  externalLiveInterestSchema,
  EXTERNAL_LIVE_INTEREST_MAX_BYTES,
  EXTERNAL_LIVE_INTEREST_HOURLY_LIMIT,
  type ExternalLiveInterest,
  EXTERNAL_LIVE_POLL_MS,
  EXTERNAL_LIVE_MAX_RESPONSE_BYTES,
  type ExternalLiveSnapshot,
} from '@/lib/external-live/types';

export function ExternalLivePage({
  initial,
  initialInterest,
  locale,
}: {
  initial: ExternalLiveSnapshot;
  initialInterest?: ExternalLiveInterest | null;
  locale: Locale;
}) {
  const [snapshot, setSnapshot] = useState(initial);
  const [playback, setPlayback] = useState(
    initial.state === 'live' && initial.broadcast?.status === 'live'
      ? initial.broadcast
      : null,
  );
  const [failed, setFailed] = useState(false);
  const [removed, setRemoved] = useState(false);
  const latestRevision = useRef(BigInt(initial.revision));
  const initialRetrySeconds = initialInterest?.status !== 'unavailable' ? initialInterest?.retryAfterSeconds : undefined;
  useEffect(() => {
    let active = true;
    let busy = false;
    let polls = 0;
    // Renew at twenty minutes, before the display's bounded handover expires.
    // Align the first renewal with the observation, not with this tab's age.
    const renewalDueAt = initial.checkedAt
      ? Date.parse(initial.checkedAt) + EXTERNAL_LIVE_CHECK_MS
      : NaN;
    let nextInterest = initialRetrySeconds !== undefined
      ? Date.now() + initialRetrySeconds * 1000
      : Number.isFinite(renewalDueAt) ? Math.max(Date.now(), renewalDueAt) : Date.now();
    let checkedAt = initial.checkedAt;
    let interestFailures = 0;
    const interestAttempts: number[] = [];
    let pending: AbortController | null = null;
    const poll = async () => {
      if (document.visibilityState === 'hidden' || busy || polls >= 960) return;
      busy = true;
      polls++;
      pending = new AbortController();
      try {
        try {
          const response = await fetch(
            `/api/external-live/${initial.id}/${initial.platform}`,
            {
              signal: AbortSignal.any([
                pending.signal,
                AbortSignal.timeout(8000),
              ]),
            },
          );
          if (response.status === 404) {
            if (active) setRemoved(true);
            return;
          }
          if (!response.ok) throw new Error('Snapshot unavailable');
          const body = await response.text();
          if (
            new TextEncoder().encode(body).length >
            EXTERNAL_LIVE_MAX_RESPONSE_BYTES
          )
            throw new Error('Snapshot too large');
          const result = externalLiveSnapshotSchema.parse(JSON.parse(body));
          if (result.id !== initial.id || result.platform !== initial.platform)
            throw new Error('Snapshot identity changed');
          if (active && BigInt(result.revision) >= latestRevision.current) {
            latestRevision.current = BigInt(result.revision);
            checkedAt = result.checkedAt;
            setSnapshot(result);
            if (result.state === 'live' && result.broadcast?.status === 'live')
              setPlayback(result.broadcast);
            else if (result.state === 'offline' || result.state === 'checking')
              setPlayback(null);
            setFailed(false);
            setRemoved(false);
          }
        } catch {
          if (active) setFailed(true);
        }
        // Read pressure must not suppress renewal. If GET fails, use the last
        // accepted evidence; a successful fresh snapshot still avoids a POST.
        if (active && Date.now() >= nextInterest && (!checkedAt || Date.now()-Date.parse(checkedAt)>=EXTERNAL_LIVE_CHECK_MS)) {
          const now = Date.now();
          while (interestAttempts.length && interestAttempts[0]! <= now-60*60_000) interestAttempts.shift();
          if (interestAttempts.length >= EXTERNAL_LIVE_INTEREST_HOURLY_LIMIT) {
            nextInterest = interestAttempts[0]! + 60*60_000;
          } else {
            interestAttempts.push(now);
            try {
              const interestResponse = await fetch(`/api/external-live/${initial.id}/${initial.platform}`, {
                method: 'POST', signal: AbortSignal.any([pending.signal,AbortSignal.timeout(8000)]),
              });
              if (interestResponse.status === 404) {
                if (active) setRemoved(true);
                return;
              }
              if (!interestResponse.ok) throw new Error('Interest unavailable');
              const text = await interestResponse.text();
              if (new TextEncoder().encode(text).length > EXTERNAL_LIVE_INTEREST_MAX_BYTES) throw new Error('Interest too large');
              const interest = externalLiveInterestSchema.parse(JSON.parse(text));
              if (interest.status === 'unavailable') throw new Error('Interest unavailable');
              interestFailures = 0;
              nextInterest = Date.now() + interest.retryAfterSeconds * 1000;
            } catch {
              interestFailures++;
              nextInterest = Date.now() + Math.min(10*60_000,60_000*2**Math.min(interestFailures-1,4));
            }
          }
        }
      } finally {
        busy = false;
      }
    };
    const timer = setInterval(() => {
      void poll();
    }, EXTERNAL_LIVE_POLL_MS);
    const visible = () => {
      void poll();
    };
    document.addEventListener('visibilitychange', visible);
    return () => {
      active = false;
      clearInterval(timer);
      pending?.abort();
      document.removeEventListener('visibilitychange', visible);
    };
  }, [initial.id, initial.platform, initial.checkedAt, initialRetrySeconds]);
  const t = (key: Parameters<typeof translate>[1], values?: Parameters<typeof translate>[2]) =>
    translate(locale, key, values);
  const b = snapshot.broadcast;
  const state = failed ? 'unavailable' : snapshot.state;
  const live = !removed && state === 'live' && b?.status === 'live';
  // Channel playback needs only the approved Twitch login. API availability
  // controls the badge, not whether Twitch can offer its native live player.
  const twitch =
    snapshot.platform === 'twitch' &&
    /^[a-zA-Z0-9_]{1,25}$/.test(snapshot.handle ?? '');
  // A removed streamer keeps the page frame — and with it the one live
  // region, so the change is announced — plus a way back home, instead of
  // collapsing the whole page to a bare line of text.
  const primary =
    !removed && (playback || twitch)
      ? {
          streamId: snapshot.id,
          platform: snapshot.platform,
          videoId: twitch ? snapshot.handle! : playback!.videoId,
          channelHandle: snapshot.handle,
          channelDisplayName: snapshot.displayName,
          thumbnailUrl: b?.thumbnailUrl ?? null,
          status: 'live' as const,
        }
      : null;
  const message = removed
    ? t('watch.externalLiveRemoved')
    : state === 'live'
      ? t('watch.externalLiveNow')
      : state === 'checking'
        ? t('watch.externalLiveChecking')
        : state === 'offline'
          ? t(snapshot.platform==='youtube' ? 'watch.externalLiveNoPublic' : 'watch.externalLiveOffline')
          : t('watch.externalLiveUnavailable');
  const channelHref = safeExternalHref(snapshot.channelUrl);
  return (
    <article
      className="ts-watch ts-watch--external"
      id="watch-shell"
      data-has-chat={primary ? 'true' : 'false'}
    >
      <div className="ts-watch-meta">
        <div className="ts-watch-player">
          {primary ? <PlayerSurface primary={primary} /> : (
            <div className="ts-external-live-empty">
              <strong>{snapshot.displayName}</strong>
              {/* The state itself is the status line under the title — one
                  live region, announced once, not twice. */}
              {removed ? (
                <Link prefetch={false} href="/">{t('notFound.home')}</Link>
              ) : (
                <p>{t('watch.externalLiveRefreshHint')}</p>
              )}
              {channelHref && <a href={channelHref} target="_blank" rel="noopener noreferrer nofollow">{t('watch.externalLiveChannel')}</a>}
            </div>
          )}
        </div>
        <div className="ts-watch-titlerow">
          <h1 className="ts-watch-title">
            {live ? b!.title : snapshot.displayName}
          </h1>
        </div>
        <p role="status" aria-live="polite">
          {message}
        </p>
        <div className="ts-watch-channelrow">
          {channelHref ? (
            <a
              href={channelHref}
              target="_blank"
              rel="noopener noreferrer nofollow"
            >
              {snapshot.displayName}
            </a>
          ) : (
            snapshot.displayName
          )}
        </div>
        {!removed && <nav aria-label={t('watch.externalLivePlatforms')}>
          {snapshot.platforms
            .filter((p) => p !== snapshot.platform)
            .map((p) => (
              <Link
                key={p}
                prefetch={false}
                href={`/${locale}/live/external/${snapshot.id}/${p}`}
              >
                {p === 'youtube' ? 'YouTube' : 'Twitch'}
              </Link>
            ))}
        </nav>}
      </div>
      {primary && (
        <aside className="ts-watch-aside">
          <Chat
            key={`${primary.platform}:${primary.videoId}`}
            primary={primary}
            chatMode="live"
          />
        </aside>
      )}
      <div className="ts-watch-extras">
        {snapshot.checkedAt && (
          <p>
            {t('watch.externalLiveChecked')}{' '}
            <LocalTime date={snapshot.checkedAt} />
          </p>
        )}
        {!removed && !live && b && b.status !== 'live' && (
          <Link
            prefetch={false}
            href={`/${locale}/watch/${snapshot.platform}/${encodeURIComponent(b.videoId)}`}
          >
            {b.status === 'scheduled'
              ? t('watch.externalLiveUpcoming', { title: b.title })
              : t('watch.externalLivePrevious', { title: b.title })}
          </Link>
        )}
      </div>
    </article>
  );
}
