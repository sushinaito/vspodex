// Format 2 type manifests: the same metadata with `types` as one compact string,
// so a production-size catalogue fits a 5.1 KB Cloudflare variable. Decoded and
// fully re-validated (order, bounds, fingerprint) by parseTypeManifest.

/** `<oid - previous oid>.<typarray - oid>` pairs in base 36; `_` marks null
 * (outside the base-36 alphabet, unlike `n`). */
export function compactTypes(types) {
  let previous = 0;
  return types.map(({ oid, typarray }) => {
    const o = oid === null ? '_' : (oid - previous).toString(36);
    if (oid !== null) previous = oid;
    const a = typarray === null ? '_' : (typarray - (oid ?? 0)).toString(36);
    return `${o}.${a}`;
  }).join(',');
}

export function compactManifest(manifest) {
  return { ...manifest, format: 2, types: compactTypes(manifest.types) };
}

/** generate-type-manifest.mjs arguments: exactly one output path, optional
 * --compact in any position. Throws before any database work otherwise. */
export function parseGeneratorArgs(args) {
  const flags = args.filter((a) => a.startsWith('-'));
  const paths = args.filter((a) => !a.startsWith('-'));
  const unknown = flags.filter((f) => f !== '--compact');
  // An empty path (e.g. an unset shell variable) is not an output file.
  if (unknown.length || paths.length !== 1 || paths[0].trim() === '') {
    throw new Error('Usage: generate-type-manifest.mjs [--compact] <new-output-file>');
  }
  return { output: paths[0], compact: flags.includes('--compact') };
}
