import { md5 } from '@noble/hashes/legacy';

/** Match the source PostgreSQL MD5 change detector for exact UTF-8 titles.
 * This is metadata provenance, never an authentication or integrity MAC.
 */
export function titleObservationHash(title: string): string {
  return Array.from(md5(new TextEncoder().encode(title)), byte => byte.toString(16).padStart(2, '0')).join('');
}
