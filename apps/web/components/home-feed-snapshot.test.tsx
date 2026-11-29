// @vitest-environment jsdom

import { act, startTransition, useLayoutEffect, useState } from 'react';
import { createRoot, hydrateRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HomeFeedSnapshot } from './home-feed-snapshot';

describe('HomeFeedSnapshot', () => {
  let host: HTMLDivElement;
  let root: Root | undefined;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    document.body.append(host);
  });

  afterEach(async () => {
    await act(async () => root?.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it('rejects an older refresh before its children can commit', async () => {
    const committed = vi.fn();
    function Panel({ label }: { label: string }) {
      useLayoutEffect(() => committed(label), [label]);
      return <p>{label}</p>;
    }
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <HomeFeedSnapshot snapshotAtMs={200}>
          <Panel label="Tsuna scheduled" />
        </HomeFeedSnapshot>,
      );
    });
    await act(async () => {
      startTransition(() => {
        root!.render(
          <HomeFeedSnapshot snapshotAtMs={100}>
            <Panel label="Older feed without Tsuna" />
          </HomeFeedSnapshot>,
        );
      });
    });

    expect(host.textContent).toBe('Tsuna scheduled');
    expect(committed.mock.calls).toEqual([['Tsuna scheduled']]);
  });

  it('accepts a newer removal while preserving mounted child state', async () => {
    function Panel({ hasTsuna }: { hasTsuna: boolean }) {
      const [selected, setSelected] = useState(false);
      return (
        <>
          <button onClick={() => setSelected(true)}>{selected ? 'Upcoming selected' : 'Select Upcoming'}</button>
          {hasTsuna && <p>Tsuna scheduled</p>}
        </>
      );
    }
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <HomeFeedSnapshot snapshotAtMs={200}><Panel hasTsuna /></HomeFeedSnapshot>,
      );
    });
    await act(async () => host.querySelector('button')!.click());
    await act(async () => {
      root!.render(
        <HomeFeedSnapshot snapshotAtMs={300}><Panel hasTsuna={false} /></HomeFeedSnapshot>,
      );
    });

    expect(host.textContent).toBe('Upcoming selected');
  });

  it('guards empty results but accepts a genuinely newer empty feed', async () => {
    root = createRoot(host);
    const render = async (snapshotAtMs: number, label: string) => {
      await act(async () => {
        root!.render(<HomeFeedSnapshot snapshotAtMs={snapshotAtMs}><p>{label}</p></HomeFeedSnapshot>);
      });
    };
    await render(200, 'Tsuna scheduled');
    await render(100, 'Nothing scheduled');
    expect(host.textContent).toBe('Tsuna scheduled');
    await render(300, 'Nothing scheduled');
    expect(host.textContent).toBe('Nothing scheduled');
    await render(200, 'Tsuna scheduled');
    expect(host.textContent).toBe('Nothing scheduled');
  });

  it('does not replace a snapshot with another render of the same cached version', async () => {
    root = createRoot(host);
    await act(async () => {
      root!.render(<HomeFeedSnapshot snapshotAtMs={200}>Accepted feed</HomeFeedSnapshot>);
    });
    await act(async () => {
      root!.render(<HomeFeedSnapshot snapshotAtMs={200}>Same query, later page render</HomeFeedSnapshot>);
    });
    expect(host.textContent).toBe('Accepted feed');
  });

  it('hydrates a cached snapshot without consulting the browser clock', async () => {
    const page = <HomeFeedSnapshot snapshotAtMs={200}><p>Tsuna scheduled</p></HomeFeedSnapshot>;
    host.innerHTML = renderToString(page);
    const onRecoverableError = vi.fn();
    await act(async () => {
      root = hydrateRoot(host, page, { onRecoverableError });
    });
    expect(onRecoverableError).not.toHaveBeenCalled();
    expect(host.textContent).toBe('Tsuna scheduled');
  });
});
