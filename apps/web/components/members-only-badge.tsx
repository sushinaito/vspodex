/**
 * Availability tags for YouTube streams: "Members only" (`isMembersOnly`) and
 * "Unavailable" (`archiveUnavailable`, an archive made private or removed).
 *
 * Presentational only: no hooks and no `'use client'`, so server components
 * (the watch page, search results) and client components (cards, heroes) both
 * render it. Callers pass the translated strings:
 * `t('stream.membersOnlyBadge')` / `t('stream.membersOnlyHint')`, or
 * `t('stream.unavailableBadge')` / `t('stream.unavailableHint')`.
 *
 * The label is always visible text, never colour alone. Card and hero
 * overlays ignore the pointer, so their `title` tooltip never shows; cards
 * put the hint in the thumbnail link's `aria-label` instead.
 */
export type MembersOnlyBadgeVariant = 'card' | 'pill' | 'search';
export type AvailabilityTone = 'members' | 'unavailable';

const VARIANT_CLASS: Record<MembersOnlyBadgeVariant, string> = {
  // Thumbnail overlays (cards, home hero, channel live hero), beside the
  // status badge; shares `.ts-cs-card__badge`'s size and type.
  card: 'ts-cs-card__badge',
  // Watch-page facts line, after the status pill.
  pill: 'ts-pill',
  // Search result thumbnail, bottom-left (status and platform hold the top).
  search: 'ts-badge',
};

/**
 * The one tag a stream shows. "Unavailable" takes precedence: a members
 * archive that was then made private cannot be played by members either.
 * Flags are read as `=== true`, so an old client chunk renders untagged.
 */
export function availabilityTone(stream: { isMembersOnly?: boolean; archiveUnavailable?: boolean }): AvailabilityTone | null {
  if (stream.archiveUnavailable === true) return 'unavailable';
  if (stream.isMembersOnly === true) return 'members';
  return null;
}

export function AvailabilityBadge({
  tone,
  variant,
  label,
  hint,
}: {
  tone: AvailabilityTone;
  variant: MembersOnlyBadgeVariant;
  label: string;
  /** Longer explanation, shown as the `title` tooltip where one can appear. */
  hint?: string;
}) {
  const base = VARIANT_CLASS[variant];
  return (
    <span className={`${base} ${base}--${tone}`} title={hint}>
      {label}
    </span>
  );
}

export function MembersOnlyBadge(props: { variant: MembersOnlyBadgeVariant; label: string; hint?: string }) {
  return <AvailabilityBadge tone="members" {...props} />;
}
