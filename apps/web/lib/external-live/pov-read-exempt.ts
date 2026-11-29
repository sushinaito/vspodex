import { POV_LIVE_IDENTITIES } from '@/lib/campaigns/pov-live-identities';

const POV_IDENTITIES = new Set(Object.values(POV_LIVE_IDENTITIES).map((id) => id.toLowerCase()));

/** A YouTube snapshot read of one of the CR Cup POV identities (a fixed,
 * reviewed set): exempt from the per-process read bucket (cache.ts). Keys are
 * `read:<identity>:<platform>[:<storage>:<namespace>]`. */
export function isPovIdentityRead(key: string): boolean {
  const [mode, id, platform] = key.split(':');
  return mode === 'read' && platform === 'youtube' && POV_IDENTITIES.has(id ?? '');
}
