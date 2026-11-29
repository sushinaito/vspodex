/**
 * Derive WHICH part of the source stream a clip covers, from nothing but the
 * clip's own description — zero quota, no extra queries.
 *
 * Two signals, in confidence order:
 *
 *   1. A `t=` deep-link on the source URL (`youtu.be/<id>?t=855`,
 *      `watch?v=<id>&t=1h2m3s`). The clipper is pointing AT the moment they
 *      cut — the strongest claim a description can make.
 *   2. Bare `h:mm:ss` / `mm:ss` timestamp marks. These are ambiguous: they
 *      can be source offsets ("名場面 1:23:45") or the clip's OWN chapter
 *      list ("0:00 オープニング"). The disambiguator is the clip's duration:
 *      a mark beyond the clip's own length cannot be a chapter of it, so it
 *      must refer to the source. Marks that fit inside the clip are
 *      discarded rather than guessed at — a wrong span is worse than none,
 *      because downstream reads it as "this window is already covered".
 *
 * The resulting span is the union hull (min → max+duration) — for a
 * compilation it says "draws from this region", not "covers it continuously".
 */

interface SourceSpan {
  startSeconds: number;
  /** Null when there is a start but nothing to project an end from. */
  endSeconds: number | null;
  method: 'description-ts';
  confidence: number;
}

/** `?t=855`, `?t=855s`, `&t=1h2m3s`, `#t=90m` — YouTube accepts all of these. */
const T_PARAM_RE = /[?&#]t=(\d+h)?(\d+m)?(\d+s?)?(?![\dhms])/i;

const TIMESTAMP_RE = /(?<![\d:])(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?![\d:])/g;

/** 12 hours — beyond any stream; a mark past this is a date or an id, not an offset. */
const MAX_PLAUSIBLE_OFFSET = 12 * 3600;

function parseTParam(raw: RegExpExecArray): number | null {
  const [, h, m, s] = raw;
  if (!h && !m && !s) return null;
  const seconds =
    (h ? parseInt(h, 10) * 3600 : 0) +
    (m ? parseInt(m, 10) * 60 : 0) +
    (s ? parseInt(s, 10) : 0);
  return seconds > 0 && seconds <= MAX_PLAUSIBLE_OFFSET ? seconds : null;
}

/**
 * Seconds offsets of every `h:mm:ss` mark in the text, deduplicated and
 * sorted. Exported for the backfill CLI's dry-run reporting.
 */
export function extractTimestampMarks(text: string): number[] {
  const out = new Set<number>();
  TIMESTAMP_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TIMESTAMP_RE.exec(text)) !== null) {
    const [, h, mm, ss] = m;
    const t = (h ? parseInt(h, 10) * 3600 : 0) + parseInt(mm!, 10) * 60 + parseInt(ss!, 10);
    if (t > 0 && t <= MAX_PLAUSIBLE_OFFSET) out.add(t);
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * Extract the source-stream window from a clip description.
 *
 * `sourceVideoId` scopes the `t=` search to the source link itself — a deep
 * link into some OTHER video (the clipper's previous upload, a related clip)
 * must not become this clip's span.
 *
 * `clipDurationSeconds` drives both the chapter-mark disambiguation and the
 * end projection; null degrades gracefully (no bare-mark signal, open end).
 */
export function extractSourceSpan(
  description: string | null | undefined,
  sourceVideoId: string | null,
  clipDurationSeconds: number | null,
): SourceSpan | null {
  if (!description || !sourceVideoId) return null;

  // Signal 1: t= on a URL that contains the source video id. Take the FIRST
  // such link — descriptions lead with the source, mirroring the convention
  // extractSourceVideoId already relies on.
  let tParam: number | null = null;
  for (const line of description.split(/\s+/)) {
    if (!line.includes(sourceVideoId)) continue;
    const m = T_PARAM_RE.exec(line);
    if (m) {
      tParam = parseTParam(m);
      if (tParam !== null) break;
    }
  }

  // Signal 2: timestamp marks provably outside the clip's own timeline.
  // Without a known clip duration there is no way to tell source offsets from
  // the clip's chapter list, so the signal is skipped entirely.
  let marks: number[] = [];
  if (clipDurationSeconds !== null && clipDurationSeconds > 0) {
    marks = extractTimestampMarks(description).filter((t) => t > clipDurationSeconds + 5);
  }

  const candidates = [...(tParam !== null ? [tParam] : []), ...marks];
  if (candidates.length === 0) return null;

  const start = Math.min(...candidates);
  const last = Math.max(...candidates);
  const end =
    clipDurationSeconds !== null && clipDurationSeconds > 0
      ? last + clipDurationSeconds
      : tParam !== null && marks.length === 0
        ? null
        : last;

  return {
    startSeconds: start,
    endSeconds: end,
    method: 'description-ts',
    // A deep-link is the clipper pointing at the moment; bare marks passed a
    // heuristic. Both are claims, not measurements — caption alignment is the
    // only method that gets to claim more than 0.9.
    confidence: tParam !== null ? 0.9 : 0.6,
  };
}
