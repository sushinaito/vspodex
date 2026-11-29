// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CollaboratorRefresh,
  useCollaboratorRefresh,
} from './_collaborator-refresh';
import {
  COLLAB_REFRESH_MS,
  type CollabSnapshot,
} from '@/lib/collaborators/refresh';
vi.mock('@/components/stream-live-state', () => ({
  STREAM_STATUS_EVENT: 'test:status',
  STREAM_VIEWERS_EVENT: 'test:viewers',
}));
const id = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const initial: CollabSnapshot = {
  streamId: id,
  status: 'live',
  isClassified: true,
  chips: [],
  live: [],
  external: [],
};
let node: HTMLDivElement, root: Root;
let fetcher: ReturnType<typeof vi.fn>;
function State() {
  const state = useCollaboratorRefresh();
  return <output>{JSON.stringify(state)}</output>;
}
async function render(
  streamId = id,
  enabled = true,
  status: 'live' | 'ended' = 'live',
) {
  await act(async () =>
    root.render(
      <CollaboratorRefresh
        key={streamId}
        streamId={streamId}
        platform="youtube"
        videoId={streamId}
        initialStatus={status}
        enabled={enabled}
      >
        <iframe title="stable player" />
        <State />
      </CollaboratorRefresh>,
    ),
  );
}
async function tick(ms = COLLAB_REFRESH_MS) {
  await act(async () => vi.advanceTimersByTimeAsync(ms));
}
const visible = (value: string) => {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value,
  });
  document.dispatchEvent(new Event('visibilitychange'));
};
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-13T00:00:00Z'));
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  sessionStorage.clear();
  visible('visible');
  node = document.createElement('div');
  document.body.append(node);
  root = createRoot(node);
  fetcher = vi
    .fn()
    .mockImplementation(async () => new Response(JSON.stringify(initial)));
  vi.stubGlobal('fetch', fetcher);
});
afterEach(async () => {
  await act(async () => root.unmount());
  node.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
describe('watch collaborator refresh lifecycle', () => {
  it('waits a minute, updates siblings and preserves the mounted iframe', async () => {
    await render();
    const player = node.querySelector('iframe');
    expect(fetcher).not.toHaveBeenCalled();
    await tick(59999);
    expect(fetcher).not.toHaveBeenCalled();
    await tick(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(node.querySelector('iframe')).toBe(player);
    expect(node.textContent).toContain('"streamId":"' + id + '"');
  });
  it('does no work when disabled and makes one finite ended-page refresh', async () => {
    await render(id, false);
    await tick(120000);
    expect(fetcher).not.toHaveBeenCalled();
    fetcher.mockResolvedValue(new Response(JSON.stringify({...initial,streamId:other,status:'ended'})));
    await render(other, true, 'ended');
    await tick(120000);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await tick(600000);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('pauses while hidden and rate-limits repeated visibility changes', async () => {
    await render();
    await act(async () => visible('hidden'));
    await tick(180000);
    expect(fetcher).not.toHaveBeenCalled();
    await act(async () => visible('visible'));
    expect(fetcher).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 5; i++)
      await act(async () => {
        visible('hidden');
        visible('visible');
      });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('keeps good data on malformed payloads and HTTP errors with exponential backoff', async () => {
    await render();
    await tick();
    const good = node.textContent;
    fetcher.mockResolvedValueOnce(new Response('{}'));
    await tick();
    expect(node.textContent).toBe(good);
    const count = fetcher.mock.calls.length;
    await tick();
    expect(fetcher).toHaveBeenCalledTimes(count); // 2-minute retry floor
    fetcher.mockResolvedValueOnce(new Response('', { status: 503 }));
    await tick();
    expect(node.textContent).toBe(good);
    await tick(180000);
    expect(fetcher).toHaveBeenCalledTimes(count + 1); // then 4 minutes
  });
  it('aborts an old visit and ignores its late response', async () => {
    let resolve!: (res: Response) => void;
    fetcher.mockImplementationOnce(
      () =>
        new Promise<Response>((r) => {
          resolve = r;
        }),
    );
    await render();
    await tick();
    const signal = fetcher.mock.calls[0]![1].signal as AbortSignal;
    await render(other);
    expect(signal.aborted).toBe(true);
    await act(async () => resolve(new Response(JSON.stringify(initial))));
    expect(node.textContent).not.toContain(id);
  });
  it('rejects wrong-stream payloads and stops when the host ends', async () => {
    await render();
    fetcher.mockResolvedValueOnce(
      new Response(JSON.stringify({ ...initial, streamId: other })),
    );
    await tick();
    expect(node.textContent).toContain('"snapshot":null');
    await act(async () =>
      window.dispatchEvent(
        new CustomEvent('test:status', {
          detail: { platform: 'youtube', videoId: id, status: 'ended' },
        }),
      ),
    );
    await tick(600000);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(node.textContent).toContain('"ended":true');
  });
});


describe('rollout rollback preservation', () => {
  it('preserves initial-render fallback when the first poll returns 204', async () => {
    await render();
    const before = node.textContent;
    fetcher.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await tick();
    await tick(600000);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(node.textContent).toBe(before);
  });
  it('preserves a last-good collaborator snapshot when a later poll returns 204', async () => {
    fetcher.mockResolvedValueOnce(new Response(JSON.stringify({
      ...initial,
      chips: [{ rawName: 'Late guest', reviewStatus: 'approved', channel: null,
        external: null, relatedStream: null }],
    })));
    await render();
    await tick();
    const before = node.textContent;
    expect(before).toContain('Late guest');
    fetcher.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await tick();
    await tick(600000);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(node.textContent).toBe(before);
  });
});

describe('refresh availability responses', () => {
  it('preserves good metadata on throttling and resumes after Retry-After', async () => {
    await render();
    await tick();
    const good = node.textContent;
    fetcher.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '120' } }));
    await tick();
    expect(node.textContent).toBe(good);
    await tick();
    expect(fetcher).toHaveBeenCalledTimes(2);
    await tick();
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(node.textContent).toBe(good);
  });
  it('clears metadata only when the host is actually missing or invisible', async () => {
    await render();
    await tick();
    fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await tick();
    expect(node.textContent).toContain('"chips":[]');
    await tick(600000);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});

it('reconciles on browser return without remounting playback or starting an ended poller',async()=>{
  fetcher.mockImplementation(async()=>new Response(JSON.stringify({...initial,status:'ended'})));
  await render(id,true,'ended');
  const player=node.querySelector('iframe');
  await tick();
  await tick(180000);
  expect(fetcher).toHaveBeenCalledTimes(1);
  await act(async()=>window.dispatchEvent(new Event('pageshow')));
  expect(fetcher).toHaveBeenCalledTimes(2);
  await tick(300000);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(node.querySelector('iframe')).toBe(player);
});

it('refreshes a changed revision immediately without remounting playback or polling unchanged revisions', async () => {
  await render();
  const iframe = node.querySelector('iframe');
  const emit = async (revision: string, videoId = id) => act(async () => {
    window.dispatchEvent(new CustomEvent('test:viewers', { detail: {
      platform: 'youtube', videoId, status: 'live', collaboratorRevision: revision,
    } }));
  });
  await emit('a'.repeat(32), other);
  expect(fetcher).not.toHaveBeenCalled();
  await emit('a'.repeat(32));
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0]![0]).toContain('?revision=' + 'a'.repeat(32));
  await emit('a'.repeat(32));
  expect(fetcher).toHaveBeenCalledTimes(1);
  await emit('b'.repeat(32));
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(node.querySelector('iframe')).toBe(iframe);
  expect(node.textContent).toContain(id);
});

it('superseded terminal requests cannot cancel their replacement or consume its reconciliation', async () => {
  const pending: Array<{ signal: AbortSignal; resolve: (value: Response) => void; reject: (reason: Error) => void }> = [];
  fetcher.mockImplementation((_url: string, options: { signal: AbortSignal }) =>
    new Promise<Response>((resolve, reject) => pending.push({ signal: options.signal, resolve, reject })));
  await render(id, true, 'ended');
  await tick();
  expect(pending).toHaveLength(1);
  const iframe = node.querySelector('iframe');
  await act(async () => window.dispatchEvent(new CustomEvent('test:viewers', { detail: {
    platform: 'youtube', videoId: id, status: 'ended', collaboratorRevision: 'b'.repeat(32),
  } })));
  expect(pending).toHaveLength(2);
  expect(pending[0]!.signal.aborted).toBe(true);
  await act(async () => pending[0]!.reject(new DOMException('Aborted', 'AbortError')));
  expect(pending[1]!.signal.aborted).toBe(false);
  await act(async () => pending[1]!.resolve(new Response(JSON.stringify({ ...initial, status: 'ended' }))));
  expect(node.textContent).toContain('"status":"ended"');
  expect(node.querySelector('iframe')).toBe(iframe);
  await tick();
  expect(pending).toHaveLength(2);
});
