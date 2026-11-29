/**
 * Admin upload for release-note screenshots. The editor converts images to
 * WebP in the browser first, so this only checks, stores and returns a URL.
 *
 * Storage: the `UPDATES_MEDIA` R2 bucket, served from its public origin
 * (`UPDATES_MEDIA_BASE_URL`) so image views never run this Worker. Under
 * `next dev` (no Cloudflare bindings) files land in a git-ignored folder in
 * `public/` instead, so the editor can be exercised locally.
 *
 * A route handler rather than a server action: action bodies are capped at
 * 1 MB, below a full-width screenshot.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { NextResponse } from 'next/server';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { getSession, isAdmin } from '@/lib/auth/session';
import { DEV_UPLOAD_BASE, EDITING_DISABLED, mediaBaseUrl, releaseNotesEditable } from '@/lib/release-notes/model';

export const runtime = 'nodejs';

const MAX_BYTES = 1_536 * 1024;

function json(status: number, body: Record<string, string>) {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

/** RIFF....WEBP — the only format the editor produces. */
function isWebp(bytes: Uint8Array): boolean {
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  return bytes.length > 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP';
}

export async function POST(request: Request) {
  // Cookie-authenticated write: refuse cross-site callers outright.
  const origin = request.headers.get('origin');
  if (origin && origin !== new URL(request.url).origin) return json(403, { error: 'Cross-site upload refused.' });
  if (!isAdmin(await getSession())) return json(403, { error: 'Not authorized.' });
  if (!releaseNotesEditable()) return json(409, { error: EDITING_DISABLED });

  const form = await request.formData().catch(() => null);
  const file = form?.get('file');
  if (!(file instanceof Blob)) return json(400, { error: 'No file received.' });
  if (file.size > MAX_BYTES) return json(413, { error: 'Image is larger than 1.5 MB after compression.' });
  const buffer = await file.arrayBuffer();
  if (!isWebp(new Uint8Array(buffer))) return json(415, { error: 'Only WebP images are accepted.' });

  const key = `updates/${new Date().getUTCFullYear()}/${crypto.randomUUID()}.webp`;
  const base = mediaBaseUrl();

  let bucket: R2Bucket | undefined;
  try {
    bucket = getCloudflareContext().env.UPDATES_MEDIA;
  } catch {
    // Not running on Cloudflare (next dev / tests).
  }

  if (bucket && base && base !== DEV_UPLOAD_BASE) {
    await bucket.put(key, buffer, {
      httpMetadata: { contentType: 'image/webp', cacheControl: 'public, max-age=31536000, immutable' },
    });
    return json(200, { url: `${base.replace(/\/+$/, '')}/${key}` });
  }

  if (process.env.NODE_ENV === 'development' && base === DEV_UPLOAD_BASE) {
    const dir = join(process.cwd(), 'public', DEV_UPLOAD_BASE, key.slice(0, key.lastIndexOf('/')));
    await mkdir(dir, { recursive: true });
    await writeFile(join(process.cwd(), 'public', DEV_UPLOAD_BASE, key), Buffer.from(buffer));
    return json(200, { url: `${DEV_UPLOAD_BASE}/${key}` });
  }

  return json(503, { error: 'Image storage is not set up yet (R2 bucket and UPDATES_MEDIA_BASE_URL).' });
}
