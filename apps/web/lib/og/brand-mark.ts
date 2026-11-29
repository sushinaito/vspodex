import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cloudflareRequestContext } from '@tsukimi/db';

const MARK_PATH = '/brand/vspodex-mark-192.png';

// One local read per instance. Loading the public origin here would add a
// self-fetch, and could fail during a domain cutover or protected preview.
// Only the finished string is kept: on Workers a promise still waiting on one
// request's I/O must not be handed to another request.
let mark: string | undefined;

async function readMark(): Promise<Uint8Array> {
  // Workers have no filesystem; the static-assets binding serves public/
  // in-process, without a network round trip or a billed request.
  const assets = cloudflareRequestContext()?.env.ASSETS as
    | { fetch(input: string): Promise<Response> }
    | undefined;
  if (assets) {
    const res = await assets.fetch(`https://assets.local${MARK_PATH}`);
    if (!res.ok) throw new Error(`brand mark asset returned ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }
  return readFile(join(process.cwd(), 'public', MARK_PATH));
}

export async function getBrandMarkDataUrl(): Promise<string> {
  mark ??= `data:image/png;base64,${Buffer.from(await readMark()).toString('base64')}`;
  return mark;
}
