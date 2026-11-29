import { createHmac } from 'node:crypto';
import { NextRequest } from 'next/server';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ getDb: vi.fn(), recordTopic: vi.fn(), values: vi.fn(), set: vi.fn(), rows: vi.fn() }));
vi.mock('@tsukimi/db', async original => ({ ...await original<object>(), getDb: h.getDb, recordVerifiedWebsubTopic: h.recordTopic }));
import { GET, POST } from './route';
const channel = 'UC1234567890123456789012';
const endpoint = `https://example.test/api/websub/clips/${channel}`;
const ctx = { params: Promise.resolve({ channelId: channel }) };
const oldTopic = `https://www.youtube.com/feeds/videos.xml?channel_id=${channel}`;
const topic = `https://www.youtube.com/xml/feeds/videos.xml?channel_id=${channel}`;
const proof = (value: string, kind: 'clips' | 'youtube') => createHmac('sha256', 'test-only')
  .update(JSON.stringify(['websub-callback-v1', new URL(endpoint).origin, kind, value]))
  .digest('hex');
const get = (value: string, mode = 'subscribe', token = proof(value, 'clips')) => GET(new NextRequest(`${endpoint}?${new URLSearchParams({
  verify: token,
  'hub.topic': value, 'hub.mode': mode, 'hub.challenge': 'verify-me', 'hub.lease_seconds': '3600',
})}`), ctx);
beforeEach(() => {
  vi.resetAllMocks(); vi.stubEnv('WEBSUB_SECRET', 'test-only');
  h.rows.mockResolvedValue([{ id: 'clip', attemptedAt: new Date() }]);
  h.set.mockReturnValue({ where: async () => {} });
  h.values.mockReturnValue({ onConflictDoNothing: async () => {} });
  h.getDb.mockReturnValue({
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({ update: () => ({ set: h.set }) }),
    select: () => ({ from: () => ({ where: () => ({ limit: h.rows }) }) }),
    update: () => ({ set: h.set }), insert: () => ({ values: h.values }),
  });
});
afterEach(() => vi.unstubAllEnvs());
it.each([topic, oldTopic])('records the exact topic that verified: %s', async verifiedTopic => {
  const response = await get(verifiedTopic);
  expect(response.status).toBe(200); expect(await response.text()).toBe('verify-me');
  expect(h.set).toHaveBeenCalledWith({ websubExpiresAt: expect.any(Date) });
  expect(h.recordTopic).toHaveBeenCalledWith(expect.anything(), 'clips', channel, verifiedTopic);
});
it.each([`${topic}-suffix`, `${topic}&other=1`, `https://example.test/?channel_id=${channel}`])('rejects a topic that only contains the channel as a substring', async invalidTopic => {
  expect((await get(invalidTopic)).status).toBe(400); expect(h.getDb).not.toHaveBeenCalled();
});
it('still acknowledges a late verification without recording a false topic', async () => {
  h.rows.mockResolvedValue([{ id: 'clip', attemptedAt: new Date(0) }]);
  expect((await get(topic)).status).toBe(200); expect(h.set).not.toHaveBeenCalled();
});
it('echoes but never reads or writes a lease with a proof from another callback or topic', async () => {
  for (const token of ['', proof(topic, 'youtube'), proof(oldTopic, 'clips')]) {
    const response = await get(topic, 'subscribe', token);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('verify-me');
    expect(h.getDb).not.toHaveBeenCalled();
    expect(h.recordTopic).not.toHaveBeenCalled();
  }
});
it('rejects unsubscribe before any database work', async () => {
  expect((await get(topic, 'unsubscribe')).status).toBe(404); expect(h.getDb).not.toHaveBeenCalled();
});
it('enqueues a signed delivery for the existing drain and preserves conflict deduplication', async () => {
  const body = `<feed><yt:videoId>clip0000001</yt:videoId><yt:channelId>${channel}</yt:channelId></feed>`;
  const signature = `sha1=${createHmac('sha1', 'test-only').update(body).digest('hex')}`;
  const response = await POST(new NextRequest(endpoint, { method: 'POST', body, headers: { 'x-hub-signature': signature } }), ctx);
  expect(response.status).toBe(204);
  expect(h.values).toHaveBeenCalledWith(expect.objectContaining({ platformVideoId: 'clip0000001', processedAt: null }));
});
