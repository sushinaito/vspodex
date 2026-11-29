'use client';

/**
 * Stream description block. YouTube/Twitch descriptions average ~1.1KB on
 * VTuber channels and routinely include URLs (Twitter, fan-merch, sponsor
 * links, channel mentions). We:
 *   - preserve line breaks (whitespace-pre-line)
 *   - linkify http(s) URLs as new-tab anchors
 *   - collapse anything past the line-clamp threshold behind a "Show more"
 *   - parse timestamped chapter lists (`0:00 Intro`, `1:23:45 End`) and surface
 *     them as clickable seek buttons that drive the YouTube player
 *
 * Pure client component because the toggle is local UI state.
 */
import { useMemo, useState } from 'react';
import { useParams } from 'next/navigation';
import { useI18n } from '@/components/i18n-provider';
import { httpUrlRe, linkifyHttpUrls } from '@/lib/http-urls';
import { formatTimecode } from '@/lib/utils';
// Line-anchored chapter pattern. `(\d{1,2}:)?(\d{1,2}):(\d{2})` matches both
// `MM:SS` and `HH:MM:SS`. `\s+` requires at least one whitespace before the
// label so we don't grab strings like `12:30PM` (no space after).
const CHAPTER_LINE_RE = /^\s*((\d{1,2}):)?(\d{1,2}):(\d{2})\s+(.+)$/;
// Spam guard: a single timestamp in the body is usually noise (someone
// quoting a moment in the chat, or a reference to a previous stream). Real
// chapter lists are always multiple entries. Hide unless ≥ 2 detected.
const MIN_CHAPTERS = 2;
const MAX_LABEL_LEN = 80;

interface Chapter {
  seconds: number;
  label: string;
}

export function extractChapters(description: string): Chapter[] {
  if (!description) return [];
  const out: Chapter[] = [];
  for (const rawLine of description.split('\n')) {
    const m = CHAPTER_LINE_RE.exec(rawLine);
    if (!m) continue;
    const hourPart = m[2];
    const left = Number(m[3]);
    const right = Number(m[4]);
    let hours = 0;
    let minutes = 0;
    let seconds = 0;
    if (hourPart !== undefined) {
      hours = Number(hourPart);
      minutes = left;
      seconds = right;
    } else {
      minutes = left;
      seconds = right;
    }
    if (!Number.isFinite(hours) || !Number.isFinite(minutes) || !Number.isFinite(seconds)) continue;
    // Seconds component is always two digits in the regex; reject anything ≥ 60.
    if (seconds >= 60) continue;
    // Without an hour component, the leftmost field is minutes — cap at 59 so
    // we reject obvious typos like `90:00` (which is ambiguous: minutes? secs?).
    if (hourPart === undefined && minutes >= 60) continue;
    // With an hour component, the middle field is minutes; same cap.
    if (hourPart !== undefined && minutes >= 60) continue;
    const totalSeconds = hours * 3600 + minutes * 60 + seconds;
    const rawLabel = m[5] ?? '';
    // Strip embedded URLs so the chapter label stays readable; the URL would
    // already be a linkified anchor in the body section below.
    const label = truncateLabel(rawLabel.replace(httpUrlRe(), '').replace(/\s+/g, ' ').trim());
    if (!label) continue;
    out.push({ seconds: totalSeconds, label });
  }
  if (out.length < MIN_CHAPTERS) return [];
  // Reject lists that don't look like real chapter indexes:
  //   - must start at 0:00 (YouTube/Holodex requirement for the native UI)
  //   - each timestamp must be strictly greater than the previous one
  // This filters out stray timestamps embedded in body copy (e.g. "Phone: 0:90",
  // "9:30 casual mention") that the line regex would otherwise pick up.
  if (out[0]!.seconds !== 0) return [];
  for (let i = 1; i < out.length; i++) {
    if (out[i]!.seconds <= out[i - 1]!.seconds) return [];
  }
  return out;
}

function truncateLabel(s: string): string {
  if (s.length <= MAX_LABEL_LEN) return s;
  return `${s.slice(0, MAX_LABEL_LEN - 1).trimEnd()}…`;
}

export const SEEK_EVENT = 'tsubaki:seek';

export interface SeekEventDetail {
  seconds: number;
}

interface Props {
  description: string;
  /** BCP 47 tag of the description text (the stream's language, not the UI's). */
  lang?: string;
}

export function StreamDescription({ description, lang }: Props) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  // Read the route platform via `useParams` so this component stays a
  // self-contained client island — page.tsx already encodes the platform in
  // the dynamic segment, so re-threading it through a prop would only add
  // noise to the RSC handoff.
  const params = useParams<{ platform?: string }>();
  const platform = params?.platform === 'youtube' ? 'youtube' : params?.platform === 'twitch' ? 'twitch' : null;
  const trimmed = description.trim();
  const chapters = useMemo(() => extractChapters(trimmed), [trimmed]);
  if (!trimmed) return null;

  const lineCount = trimmed.split('\n').length;
  // Don't show the toggle if the body is already short enough to display
  // fully — the line-clamp only kicks in past the threshold.
  const COLLAPSED_LINE_LIMIT = 6;
  const overflows = lineCount > COLLAPSED_LINE_LIMIT || trimmed.length > 400;
  // Twitch's embed JS SDK doesn't expose a reliable seek across DVR/live, so
  // we restrict click-to-seek to YouTube. Chapters are still parsed; we just
  // don't render the interactive list on non-youtube watch pages.
  const showChapters = chapters.length >= MIN_CHAPTERS && platform === 'youtube';

  return (
    <div className="ts-watch-desc" lang={lang}>
      {showChapters && <ChapterList chapters={chapters} />}
      <div
        className={`ts-watch-desc__body${expanded || !overflows ? ' is-expanded' : ''}`}
      >
        {linkifyHttpUrls(trimmed, 'ts-watch-desc__link')}
      </div>
      {overflows && (
        <button
          type="button"
          className="ts-watch-desc__toggle"
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? t('common.showLess') : t('common.showMore')}
        </button>
      )}
    </div>
  );
}

function ChapterList({ chapters }: { chapters: Chapter[] }) {
  const { t } = useI18n();
  return (
    <section className="ts-watch-chapters" aria-label={t('watch.chaptersTitle')}>
      <h3 className="ts-watch-chapters__title">{t('watch.chaptersTitle')}</h3>
      <ol className="ts-watch-chapters__list">
        {chapters.map((c, i) => {
          const time = formatTimecode(c.seconds);
          return (
            <li key={`${c.seconds}-${i}`}>
              <button
                type="button"
                className="ts-watch-chapters__btn"
                data-seconds={c.seconds}
                aria-label={t('watch.chapterSeekAria', { time })}
                onClick={() => {
                  window.dispatchEvent(
                    new CustomEvent<SeekEventDetail>(SEEK_EVENT, {
                      detail: { seconds: c.seconds },
                    }),
                  );
                }}
              >
                <span className="ts-watch-chapter__time">{time}</span>
                <span className="ts-watch-chapter__label">{c.label}</span>
              </button>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

