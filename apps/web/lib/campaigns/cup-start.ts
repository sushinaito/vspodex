import { CR_CUP_APEX_11, campaignPlayers, campaignTeam, vspoSlugs } from './cr-cup-apex-11';
import { POV_LIVE_IDENTITIES } from './pov-live-identities';

/**
 * The CR Cup "cup-start" discovery window (owner-approved 2026-10-01): for 30
 * minutes after the squad's ぶいすぽっ！ member goes live with a CR-Cup-titled
 * stream, a mounted non-VSPO YouTube POV is re-checked on the event lane
 * (2-minute cadence) instead of the 20-minute viewer floor, until it is found
 * live. One window per account per JST day. The server computes the start
 * from the database (migration 0117); nothing here is trusted as a claim.
 */
export const CUP_START_WINDOW_MS = 30 * 60_000;

export interface CupStartHosts {
  /** Roster channel slugs whose cup go-live opens the window. */
  slugs: string[];
  /** The campaign's cup title pattern (Postgres ARE, case-insensitive). */
  titlePattern: string;
}

/**
 * Which roster channels open the window for an approved POV identity: the
 * squad's VSPO member, or every VSPO member in the cup for a squad without
 * one. Static (campaign config and the approved channel bindings), so the
 * interest POST costs no extra lookup; null for anyone else.
 */
export function cupStartHosts(identity: string): CupStartHosts | null {
  const wanted = identity.toLowerCase();
  const channel = Object.entries(POV_LIVE_IDENTITIES).find(([, id]) => id === wanted)?.[0];
  if (!channel) return null;
  const player = campaignPlayers().find((p) => p.youtubeChannelId === channel && !p.vspoSlug);
  if (!player) return null;
  const mate = campaignTeam(player.team)?.players.find((p) => p.vspoSlug)?.vspoSlug;
  return { slugs: mate ? [mate] : vspoSlugs(), titlePattern: CR_CUP_APEX_11.archiveTitlePattern };
}

interface HintPlayer { vspoSlug: string | null; live: { videoId: string } | null }
interface HintTeam { players: readonly HintPlayer[] }

/**
 * The page's hint of which cup hosts are live for this squad, as sorted
 * `slug:videoId` entries ('' when none): its VSPO member, or every VSPO
 * member in the cup for a squad without one. The broadcast is part of the
 * identity so a host's restart reads as a new go-live, and the same live
 * host seen again does not. Only a hint: the server recomputes the day's
 * first cup go-live and answers from that.
 */
export function cupStartHint(team: HintTeam, teams: readonly HintTeam[]): string {
  const own = team.players.filter((p) => p.vspoSlug);
  const hosts = own.length > 0 ? own : teams.flatMap((t) => t.players.filter((p) => p.vspoSlug));
  return [...new Set(hosts.flatMap((p) => (p.live ? [`${p.vspoSlug}:${p.live.videoId}`] : [])))].sort().join(',');
}
