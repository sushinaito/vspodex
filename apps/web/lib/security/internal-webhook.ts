import { createHmac, timingSafeEqual } from 'node:crypto';

// Both internal contracts contain a few tags or a page cursor.
const MAX_BODY_BYTES = 4096;

export async function readSignedInternalBody(request: Request): Promise<string | Response> {
  const secret = process.env.INTERNAL_API_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      console.error('Internal webhook refused: INTERNAL_API_SECRET is missing');
      return new Response('Server misconfigured', { status: 500 });
    }
    return new Response('Signature required', { status: 401 });
  }

  const match = /^sha256=([a-f0-9]+)$/i.exec(request.headers.get('x-tsubaki-signature') ?? '');
  if (!match) return new Response('Missing signature', { status: 400 });
  if (match[1]!.length !== 64) return new Response('Bad signature', { status: 403 });

  if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) {
    return new Response('Request body too large', { status: 413 });
  }

  const body = Buffer.alloc(MAX_BODY_BYTES);
  let length = 0;
  const reader = request.body?.getReader();
  if (reader) {
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if (chunk.value.byteLength > MAX_BODY_BYTES - length) {
          void reader.cancel().catch(() => {});
          return new Response('Request body too large', { status: 413 });
        }
        body.set(chunk.value, length);
        length += chunk.value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
  }

  const bytes = body.subarray(0, length);
  const digest = createHmac('sha256', secret).update(bytes).digest();
  if (!timingSafeEqual(digest, Buffer.from(match[1]!, 'hex'))) {
    return new Response('Bad signature', { status: 403 });
  }
  return new TextDecoder().decode(bytes);
}
