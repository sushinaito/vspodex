type Pair = { oid: number | null; typarray: number | null };
export function compactTypes(types: readonly Pair[]): string;
export function compactManifest<T extends { types: readonly Pair[] }>(manifest: T): Omit<T, 'format' | 'types'> & { format: 2; types: string };
export function parseGeneratorArgs(args: readonly string[]): { output: string; compact: boolean };
