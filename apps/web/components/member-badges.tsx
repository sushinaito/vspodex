import {
  legacyTeamName,
  legacyTeamColor,
  branchLabel,
} from '@/lib/member-meta';

interface Props {
  country: string | null;
  legacyTeam: string | null;
  /** Localized accessible name for the badge group (e.g. "member tags"). */
  ariaLabel: string;
  /** Optional: when set, badges use small-text styling for use in dropdowns. */
  size?: 'normal' | 'small';
}

/**
 * Compact branch + legacy-team badge row. Renders nothing when none of the
 * metadata is present (e.g. for non-VSpo channels).
 */
export function MemberBadges({ country, legacyTeam, ariaLabel, size = 'normal' }: Props) {
  const branch = branchLabel(country);
  const team = legacyTeam;
  const teamFull = legacyTeamName(legacyTeam);
  const teamColor = legacyTeamColor(legacyTeam);

  if (!branch && !team) return null;

  const cls = size === 'small' ? 'ts-mbadges ts-mbadges--sm' : 'ts-mbadges';
  return (
    <span className={cls} aria-label={ariaLabel}>
      {branch && (
        <span className={`ts-mbadge ts-mbadge--branch ts-mbadge--branch-${branch.toLowerCase()}`}>
          {branch}
        </span>
      )}
      {team && (
        <span
          className="ts-mbadge ts-mbadge--team"
          style={teamColor ? ({ '--mbadge-team-color': teamColor } as React.CSSProperties) : undefined}
          title={teamFull ?? undefined}
        >
          {team}
        </span>
      )}
    </span>
  );
}
