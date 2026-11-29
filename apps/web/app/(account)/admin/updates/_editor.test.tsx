// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const save = vi.hoisted(() => vi.fn());
const push = vi.hoisted(() => vi.fn());
vi.mock('@/lib/release-notes/actions', () => ({ saveReleaseNoteAction: save, deleteReleaseNoteAction: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push, replace: vi.fn() }) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a>,
}));

const { ReleaseEditor } = await import('./_editor');

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

let host: HTMLDivElement;
let root: Root;

async function render(items: Parameters<typeof ReleaseEditor>[0]['initial']['items'], id?: string) {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(<ReleaseEditor editable initial={{ id, releaseDate: '2026-09-30', status: 'draft', items }} />));
}

const button = (label: string) =>
  [...host.querySelectorAll('button')].find((b) => b.textContent?.trim().startsWith(label))!;

describe('ReleaseEditor async continuations', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    window.history.replaceState(null, '', '/admin/updates/new');
    save.mockReset();
    push.mockReset();
  });
  afterEach(async () => {
    await act(async () => root?.unmount());
    host?.remove();
    vi.unstubAllGlobals();
  });

  it('does not rewrite the URL when a first save finishes after the editor was left', async () => {
    const pending = deferred<{ ok: true; id: string }>();
    save.mockReturnValue(pending.promise);
    await render([{ kind: 'new', text: { ja: 'テスト' } }]);
    await act(async () => button('Publish').click());
    // The administrator confirms leaving; the destination replaces the editor.
    await act(async () => root.unmount());
    window.history.pushState(null, '', '/admin/updates');
    await act(async () => pending.resolve({ ok: true, id: '0f8fad5b-d9cb-469f-a165-70867728950e' }));
    expect(window.location.pathname).toBe('/admin/updates');
  });

  describe('screenshot uploads', () => {
    let upload: ReturnType<typeof deferred<Response>>;
    beforeEach(() => {
      upload = deferred<Response>();
      vi.stubGlobal('fetch', vi.fn(() => upload.promise));
      vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 800, height: 500, close() {} })));
      HTMLCanvasElement.prototype.getContext = vi.fn(() => ({ drawImage() {} })) as never;
      HTMLCanvasElement.prototype.toBlob = function (cb: BlobCallback) {
        cb(new Blob(['RIFF....WEBP'], { type: 'image/webp' }));
      };
    });

    async function startUpload() {
      const input = host.querySelector<HTMLInputElement>('input[type=file]')!;
      const dt = { files: [new File(['x'], 'a.png', { type: 'image/png' })] };
      Object.defineProperty(input, 'files', { value: dt.files, configurable: true });
      await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })));
      await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    }
    const done = () =>
      act(async () => upload.resolve(new Response(JSON.stringify({ url: '/images/updates/dev-uploads/updates/2026/0f8fad5b-d9cb-469f-a165-70867728950e.webp' }))));

    it('does not restore screenshots removed while an upload was pending', async () => {
      await render([{ kind: 'improved', text: { en: 'x' }, compare: { before: '/images/updates/a.webp', after: '/images/updates/b.webp' } }]);
      await startUpload();
      await act(async () => button('Remove screenshots').click());
      await done();
      expect(button('+ Before / after screenshots')).toBeTruthy();
      expect(host.querySelectorAll('li img')).toHaveLength(0);
    });

    it('does not let a stale upload fill a newly added comparison', async () => {
      await render([{ kind: 'improved', text: { en: 'x' }, compare: { before: '', after: '' } }]);
      await startUpload();
      await act(async () => button('Remove screenshots').click());
      await act(async () => button('+ Before / after screenshots').click());
      await done();
      expect(host.querySelectorAll('li img')).toHaveLength(0);
    });
  });
});
