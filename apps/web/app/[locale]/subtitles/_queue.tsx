'use client';

import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import Link from 'next/link';
import { useI18n } from '@/components/i18n-provider';
import { LocalTime } from '@/components/local-time';
import { useDisplayClock } from '@/components/console/use-display-clock';
import { useVisibleInterval } from '@/lib/client-query';
import { thumbAt } from '@/lib/img';
import { subtitleJobDisplay, SUBTITLE_STAGES, type SubtitleQueueSnapshot } from '@/lib/subtitles/catalog-model';

export function SubtitleQueue() {
  const { t } = useI18n();
  const [snapshot, setSnapshot] = useState<SubtitleQueueSnapshot | null>(null);
  const [failed, setFailed] = useState(false);
  const request = useRef<AbortController | null>(null);
  const nextAutomaticAt = useRef(0);
  const mounted = useRef(true);
  const now = useDisplayClock();
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; request.current?.abort(); }; }, []);
  const refresh = useCallback(async (signal?: AbortSignal) => {
    if ((request.current && !request.current.signal.aborted) || signal?.aborted || (signal && Date.now() < nextAutomaticAt.current)) return;
    const controller = new AbortController();
    request.current = controller;
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    const timeout = window.setTimeout(() => controller.abort(), 8_000);
    try {
      // One fixed cache version retires the previous stacked SWR snapshot;
      // never use a per-request cache buster or bypass the shared CDN cache.
      const response = await fetch('/api/subtitles/queue?v=2', { signal: controller.signal });
      if (!response.ok) throw new Error('queue_unavailable');
      const data: SubtitleQueueSnapshot = await response.json();
      if (!Array.isArray(data.items) || !Number.isFinite(Date.parse(data.asOf))) throw new Error('invalid_queue');
      if (!mounted.current || controller.signal.aborted || request.current !== controller) return;
      // Solo streams waiting for plan capacity change only when one starts (see the route).
      nextAutomaticAt.current = Date.now() + (data.items.some((item) => item.stage !== 'waiting') ? 60_000 : 300_000);
      setSnapshot(data); setFailed(false);
    } catch {
      // Teardown (including React's development remount) is not a failed
      // refresh. Let the replacement effect fetch immediately.
      if (signal?.aborted || !mounted.current || request.current !== controller) return;
      nextAutomaticAt.current = Date.now() + 300_000;
      setFailed(true);
    } finally {
      window.clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
      if (request.current === controller) request.current = null;
    }
  }, []);
  // Keep the loop stable: changing its interval restarts it immediately and
  // would accidentally retry a failed request instead of backing off.
  useVisibleInterval(refresh, 60_000);
  const jobs = snapshot?.items.map((item) => ({ item, ...subtitleJobDisplay(item, now ?? Date.parse(snapshot.asOf)) })) ?? [];
  const active = jobs.filter((job) => job.index >= 0).length;
  const queued = (snapshot?.total ?? 0) - active;
  const lastActivity = snapshot?.items.reduce<string | null>((latest, item) => !latest || item.updatedAt > latest ? item.updatedAt : latest, null);
  const stages = [t('watch.subsStageDownloading'), t('watch.subsStageAsr'), t('watch.subsStageTranslating')];
  const compact = jobs.length === 0;
  return <section className={`ts-translation-lane${compact ? ' ts-translation-lane--compact' : ''}`} aria-labelledby="translation-progress">
    <div className="ts-translation-lane__head">
      <h2 id="translation-progress">{t('subtitles.inProgress')}</h2>
      {snapshot ? <span>{snapshot.total > snapshot.items.length ? t('subtitles.queueShowing', { count: snapshot.items.length, total: snapshot.total }) : t('subtitles.queueCount', { active, queued })}</span> : null}
      {compact && !snapshot && !failed ? <span className="ts-translation-lane__status" role="status">{t('subtitles.queueLoading')}</span> : null}
      {compact && snapshot ? <span className="ts-translation-lane__status">{t('subtitles.queueEmpty')}</span> : null}
      <span className="ts-translation-lane__rule" />
      {lastActivity ? <span className={`ts-translation-lane__activity${active ? ' is-active' : ''}`}>
        <i />{t(active ? 'subtitles.processing' : 'subtitles.waiting')} · <LocalTime date={lastActivity} mode="relative" />
      </span> : null}
    </div>
    {!compact ? <div className="ts-translation-lane__scroll" role="list">
      {jobs.map(({ item, index, pct, stale }) => {
        const thumb = thumbAt(item.thumbnailUrl, 'hq');
        return <article key={`${item.platform}:${item.videoId}`} role="listitem"
          className={`ts-translation-job${index >= 0 ? ' is-active' : ' is-queued'}`}
          style={{ '--job-accent': item.accent ?? 'var(--ts-accent)' } as CSSProperties}>
          <Link href={`/watch/${item.platform}/${item.videoId}`} prefetch={false} className="ts-translation-job__thumb" aria-label={item.title}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            {thumb ? <img src={thumb} alt="" loading="lazy" /> : null}
          </Link>
          <div className="ts-translation-job__body">
            <Link href={`/channel/${item.slug}`} prefetch={false} className="ts-translation-job__channel">{item.channelName}</Link>
            <Link href={`/watch/${item.platform}/${item.videoId}`} prefetch={false} className="ts-translation-job__title">{item.title}</Link>
            <div className="ts-translation-job__track" role={index >= 0 ? 'progressbar' : undefined}
              aria-label={index >= 0 ? `${item.title} · ${stages[index]}` : undefined}
              aria-valuemin={index >= 0 ? 0 : undefined} aria-valuemax={index >= 0 ? 100 : undefined}
              aria-valuenow={pct ?? undefined}>
              {SUBTITLE_STAGES.map((stage, i) => <span key={stage} className={i < index ? 'is-done' : i === index ? 'is-current' : ''}>
                <i className={i === index && pct === null ? 'is-indeterminate' : ''}
                  style={{ width: `${i < index ? 100 : i === index ? pct ?? 30 : 0}%` }} />
              </span>)}
            </div>
            <div className="ts-translation-job__steps">{stages.map((label, i) => <span key={label} className={i === index ? 'is-current' : ''}>{label}</span>)}
              <b>{item.stage === 'waiting' ? t('subtitles.waitingCapacity') : stale ? t('subtitles.resume') : index < 0 ? t('subtitles.queued') : pct !== null ? `${pct}%` : ''}</b>
            </div>
          </div>
        </article>;
      })}
    </div> : null}
    {snapshot && snapshot.total > jobs.length ? <p className="ts-translation-lane__note">{t('subtitles.queueMore', { count: snapshot.total - jobs.length })}</p> : null}
    {failed ? <p className="ts-translation-lane__note" role="status">
      {t(snapshot ? 'subtitles.refreshFailed' : 'subtitles.queueUnavailable')}
      {snapshot ? <> · <LocalTime date={snapshot.asOf} mode="relative" /></> : null}
      <button type="button" onClick={() => void refresh()}>{t('subtitles.retry')}</button>
    </p> : null}
  </section>;
}
