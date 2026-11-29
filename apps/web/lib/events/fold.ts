/**
 * Team-event folding for the ongoing-events query (pure, unit-tested).
 *
 * Tournament/scrim POVs are deliberately filed on per-team events
 * (`tag` + T1, T2, … — a shared event would chip every team onto every POV;
 * see the grok-second-pass prompt), but for the home banner and the
 * multi-view picker they are one event: the viewer picks perspectives
 * across teams. Fold only when at least two live events share the stripped
 * base, so an unrelated tag that merely ends in T<digits> stays its own
 * group.
 */

export interface FoldableEvent<R extends { channel: { id: string } }> {
  eventId: string;
  eventTag: string | null;
  title: string;
  description: Record<string, string> | null;
  bannerHidden: boolean;
  roster: R[];
}

interface FoldedEventGroup<R extends { channel: { id: string } }> {
  /** Representative member event id — stable key, and what new `?mv=` links carry. */
  eventId: string;
  /** Every member event id, so older per-team `?mv=` links still resolve. */
  eventIds: string[];
  title: string;
  description: Record<string, string> | null;
  bannerHidden: boolean;
  roster: R[];
  /** Group key: `tag:<base>` for folded groups, the event id otherwise. */
  groupKey: string;
  /**
   * Stripped tag base (`レオカス` for `レオカスT4`; the tag itself when it has
   * no team suffix), null for untagged events. Set whether or not the group
   * folded: the caller uses it to find sibling sub-events that have no live
   * POV right now (see `attachSiblingEventIds`), and a fold needs ≥2 live
   * siblings, so exactly the case that matters is the one with no fold.
   */
  tagBase: string | null;
}

const TEAM_SUFFIX = /^(.*\S)T\d+$/;

/** `レオカスT4` → `レオカス`; a tag without a team suffix is its own base. */
export const eventTagBase = (tag: string | null): string | null => {
  if (!tag) return null;
  const m = TEAM_SUFFIX.exec(tag);
  return m ? m[1]! : tag;
};

const baseOf = eventTagBase;

export function foldEventGroups<R extends { channel: { id: string } }>(
  events: Iterable<FoldableEvent<R>>,
): FoldedEventGroup<R>[] {
  const list = [...events];

  const byBase = new Map<string, number>();
  for (const ev of list) {
    const base = baseOf(ev.eventTag);
    if (base) byBase.set(base, (byBase.get(base) ?? 0) + 1);
  }

  const groups = new Map<string, FoldedEventGroup<R>>();
  for (const ev of list) {
    const base = baseOf(ev.eventTag);
    const folded = base !== null && (byBase.get(base) ?? 0) >= 2;
    const key = folded ? `tag:${base}` : ev.eventId;
    let g = groups.get(key);
    if (!g) {
      g = {
        eventId: ev.eventId,
        eventIds: [],
        // A per-team title ("… TEAM 4") is wrong for the folded banner row;
        // the bare tag is the umbrella event's natural name (titles default
        // to the tag, per schema).
        title: folded ? base! : ev.title,
        description: null,
        bannerHidden: false,
        roster: [],
        groupKey: key,
        tagBase: base,
      };
      groups.set(key, g);
    }
    g.eventIds.push(ev.eventId);
    // Curation lives on whichever member event the routine touched: adopt
    // the first non-null description in the group, and its hide flag with
    // it, so hiding the curated member hides the folded row.
    if (g.description === null && ev.description !== null) {
      g.description = ev.description;
      g.bannerHidden = ev.bannerHidden;
      g.eventId = ev.eventId;
    } else if (g.description === null) {
      g.bannerHidden = g.bannerHidden || ev.bannerHidden;
    }
    for (const s of ev.roster) {
      // Cross-team dedupe by channel, same reason as the per-event dedupe:
      // duplicate tiles for one channel.
      if (g.roster.some((r) => r.channel.id === s.channel.id)) continue;
      g.roster.push(s);
    }
  }

  return [...groups.values()];
}

/**
 * Widen each tagged group's `eventIds` with every sibling sub-event that
 * shares its tag base — including siblings with NO live POV, which
 * `foldEventGroups` never sees because its input is "events with a live
 * stream".
 *
 * Why: a `?mv=` link carries the group's representative event id, which is
 * whichever member the routine curated — say T4 of a four-team scrim. When
 * T4's POVs end while T9 still has two live, T4 drops out of the candidates,
 * the fold collapses to the lone T9 event (`eventIds = [T9]`), and the
 * T4-minted link fell back to a plain watch page although the event is still
 * live. Membership has to cover the whole tag family, not just the live part.
 *
 * `siblings` is the caller's `stream_event` lookup (typically a
 * `starts_with(event_tag, base)` prefetch); rows whose tag base differs are
 * ignored here, so `レオカスタム` never joins `レオカス`. Representative id,
 * roster, curation and fold structure are untouched — only `eventIds` grows.
 */
export function attachSiblingEventIds<R extends { channel: { id: string } }>(
  groups: FoldedEventGroup<R>[],
  siblings: Iterable<{ eventId: string; eventTag: string | null }>,
): FoldedEventGroup<R>[] {
  const idsByBase = new Map<string, string[]>();
  for (const s of siblings) {
    const base = eventTagBase(s.eventTag);
    if (!base) continue;
    const list = idsByBase.get(base) ?? [];
    list.push(s.eventId);
    idsByBase.set(base, list);
  }
  return groups.map((g) => {
    const extra = g.tagBase === null ? undefined : idsByBase.get(g.tagBase);
    if (!extra || extra.length === 0) return g;
    const seen = new Set(g.eventIds);
    const eventIds = [...g.eventIds];
    for (const id of extra) {
      if (seen.has(id)) continue;
      seen.add(id);
      eventIds.push(id);
    }
    return eventIds.length === g.eventIds.length ? g : { ...g, eventIds };
  });
}
