/**
 * The identity a native (D1) web request is pinned to, kept dependency-free so
 * the Workers entry can import it without pulling the schema or text tables
 * into its bundle. `web-root.test.mjs` asserts these equal the generated
 * `D1_CATALOG_HASH`, `POSTGRES_TEXT_PROFILE.id` and the search option bounds.
 */
export const NATIVE_CATALOG_HASH = '886ddfddf15fc1ccecac376e3c14b76b456405d17ce9a5645822928fdd73402a';
export const NATIVE_TEXT_PROFILE_ID = 'pglite-0.3.14-C.UTF-8-6e67fe604efa8e353cd0acce02db1de466f9c5e0378c1d71592bf21556e25701';
export const NATIVE_SIMILARITY_THRESHOLD = 0.3;
export const NATIVE_POSTING_BUDGET = 20000;

export interface NativeSearchOptions { textProfile: string; similarityThreshold: number; postingBudget?: number }

/** Same checks as `validateSongSearchOptions`, without its imports. */
export function validateNativeSearchOptions(options: NativeSearchOptions): void {
  if (options.textProfile !== NATIVE_TEXT_PROFILE_ID) throw Error('Unverified song text profile');
  if (options.similarityThreshold !== NATIVE_SIMILARITY_THRESHOLD) throw Error('Unverified song similarity threshold');
  const budget = options.postingBudget ?? NATIVE_POSTING_BUDGET;
  if (!Number.isInteger(budget) || budget < 1 || budget > NATIVE_POSTING_BUDGET) throw Error('Invalid song posting budget');
}
