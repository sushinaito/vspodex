import { beforeEach, describe, expect, it, vi } from 'vitest';

const session = vi.hoisted(() => ({ current: null as null | { roles: string[] } }));
vi.mock('@/lib/auth/session', () => ({
  getSession: async () => session.current,
  isAdmin: (s: { roles: string[] } | null) => !!s?.roles.includes('admin'),
}));
vi.mock('@opennextjs/cloudflare', () => ({
  getCloudflareContext: () => {
    throw new Error('not on Cloudflare');
  },
}));

const { POST } = await import('./route');

const WEBP = new Uint8Array([...'RIFF\0\0\0\0WEBPVP8 '].map((c) => c.charCodeAt(0)));

function upload(bytes: Uint8Array, headers: Record<string, string> = {}) {
  const body = new FormData();
  body.append('file', new Blob([bytes], { type: 'image/webp' }), 'x.webp');
  return POST(new Request('https://vspodex.app/api/admin/updates/image', { method: 'POST', body, headers }));
}

describe('POST /api/admin/updates/image', () => {
  beforeEach(() => {
    session.current = null;
    vi.unstubAllEnvs();
    vi.stubEnv('RELEASE_NOTES_EDITABLE', '1');
  });

  it('refuses uploads where release-note editing is disabled', async () => {
    session.current = { roles: ['admin'] };
    vi.stubEnv('RELEASE_NOTES_EDITABLE', '');
    vi.stubEnv('NODE_ENV', 'production');
    const res = await upload(WEBP);
    expect(res.status).toBe(409);
  });

  it('refuses anyone who is not an admin', async () => {
    expect((await upload(WEBP)).status).toBe(403);
    session.current = { roles: ['moderator'] };
    expect((await upload(WEBP)).status).toBe(403);
  });

  it('refuses cross-site requests before reading the session', async () => {
    session.current = { roles: ['admin'] };
    const res = await upload(WEBP, { origin: 'https://evil.example' });
    expect(res.status).toBe(403);
  });

  it('accepts only real WebP bytes within the size cap', async () => {
    session.current = { roles: ['admin'] };
    expect((await upload(new TextEncoder().encode('not an image at all'))).status).toBe(415);
    const big = new Uint8Array(1_536 * 1024 + 1);
    big.set(WEBP);
    expect((await upload(big)).status).toBe(413);
  });

  it('reports missing storage instead of pretending to succeed', async () => {
    session.current = { roles: ['admin'] };
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('UPDATES_MEDIA_BASE_URL', '');
    expect((await upload(WEBP)).status).toBe(503);
  });
});
