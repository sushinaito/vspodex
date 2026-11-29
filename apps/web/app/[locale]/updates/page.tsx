import type { Metadata } from 'next';
import Link from 'next/link';
import { translate, type Locale } from '@/lib/i18n';
import { localeFromParams } from '@/lib/i18n-route';
import { tFor } from '@/lib/i18n-server';
import { pickText } from '@/lib/release-notes/model';
import { getPublishedReleaseNotes } from '@/lib/release-notes/read';
import { UpdateCompare } from './_compare';
import { MarkUpdatesSeen } from './_mark-seen';
import './updates.css';

// Notes are edited in /admin/updates, so this renders per request like the
// other TEMP-UNCACHE public pages: the data comes from one tagged cache entry
// (refreshed on publish), and the CDN rule in cdn-temp-uncache-headers.mjs
// shares the HTML between visitors. No session/cookie reads on this route.
export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ locale: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const locale = await localeFromParams(params);
  return {
    title: translate(locale, 'updates.title'),
    description: translate(locale, 'updates.description'),
  };
}

function formatDate(id: string, locale: Locale) {
  return new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: 'Asia/Tokyo',
  }).format(new Date(`${id}T00:00:00+09:00`));
}

export default async function UpdatesPage({ params }: Props) {
  const locale = await localeFromParams(params);
  const t = tFor(locale);
  const notes = await getPublishedReleaseNotes();

  return (
    <div className="ts-page">
      <MarkUpdatesSeen latestId={notes[0]?.id ?? null} />
      <div className="ts-updates">
        <header className="ts-updates__head">
          <h1>{t('updates.title')}</h1>
          <p>{t('updates.description')}</p>
        </header>

        {notes.length === 0 ? (
          <p className="ts-updates__empty">{t('updates.empty')}</p>
        ) : (
          <ol className="ts-updates__list">
            {notes.map((release, i) => (
              <li key={release.id} id={release.id} className="ts-updates__release">
                <div className="ts-updates__meta">
                  <time dateTime={release.id}>{formatDate(release.id, locale)}</time>
                  {i === 0 ? <span className="ts-updates__latest">{t('updates.latest')}</span> : null}
                </div>
                <div className="ts-updates__body">
                  <ul>
                    {release.items.map((item, j) => {
                      const text = pickText(item.text, locale);
                      return (
                        <li key={j}>
                          <div className="ts-updates__item">
                            <span className={`ts-updates__tag ts-updates__tag--${item.kind}`}>
                              {t(`updates.kind.${item.kind}`)}
                            </span>
                            <span>{text}</span>
                          </div>
                          {item.links ? (
                            <div className="ts-updates__links">
                              {item.links.map((link) => (
                                <Link key={link.href} href={link.href} prefetch={false} className="ts-link">
                                  {pickText(link.label, locale)}
                                </Link>
                              ))}
                            </div>
                          ) : null}
                          {item.compare ? (
                            <UpdateCompare
                              srcs={item.compare}
                              labels={{ before: t('updates.before'), after: t('updates.after') }}
                              alt={text}
                              closeLabel={t('updates.close')}
                            />
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              </li>
            ))}
          </ol>
        )}
      </div>
    </div>
  );
}
