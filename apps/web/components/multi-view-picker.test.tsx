// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MultiViewPicker, type MultiViewPickerLabels, type PickerCandidate } from './multi-view-picker';

const labels: MultiViewPickerLabels = {
  title: 'Multi-view', scope: 'scope', boardHeading: 'Board', boardHint: 'hint', budget: 'budget',
  budgetRemaining: 'remaining', budgetFull: 'full', listHeading: 'Available sources', mainWindow: 'Main',
  screen: 'Add screen', screenOn: 'Screen on', chat: 'Add chat', chatOn: 'Chat on', screenNoun: 'Screen',
  chatNoun: 'Chat', guest: 'Guest', link: 'Link', watching: 'Watching', remove: 'Remove', close: 'Close',
  dragHint: 'drag', promote: 'promote', promoteBlocked: 'blocked', empty: 'empty', emptyHero: 'no hero',
  noSources: 'none', chatUnavailable: 'no chat', viewers: (n) => `${n} watching`,
};

const candidate = (id: string, extra: Partial<PickerCandidate> = {}): PickerCandidate => ({
  id, displayName: id, avatarUrl: null, title: `${id} title`, thumbnailUrl: null,
  concurrentViewers: null, isExternal: false, ...extra,
});

describe('MultiViewPicker source list', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  async function render(listTools?: React.ReactNode, labelOverrides: Partial<MultiViewPickerLabels> = {}) {
    const onChange = vi.fn();
    await act(async () => root.render(
      <MultiViewPicker
        variant="dock"
        labels={{ ...labels, ...labelOverrides }}
        candidates={[
          candidate('host', { isCurrent: true }),
          candidate('pasted', { isLink: true }),
          candidate('guest', { isExternal: true }),
        ]}
        tiles={[{ kind: 'stream', candidateId: 'host' }]}
        limit={9}
        canLead={() => true}
        canRemove={(item) => item.candidateId !== 'host'}
        onChange={onChange}
        onClose={() => {}}
        listTools={listTools}
      />,
    ));
    return onChange;
  }
  const row = (name: string) => [...container.querySelectorAll('.ts-mvp__row')]
    .find((r) => r.querySelector('.ts-mvp__name')?.textContent === name)!;

  it('renders list tools between the source heading and the list', async () => {
    await render(<form data-testid="tools" />);
    const heading = container.querySelector('.ts-mvp__listhead')!;
    const tools = container.querySelector('[data-testid="tools"]')!;
    expect(heading.nextElementSibling).toBe(tools);
    expect(tools.compareDocumentPosition(container.querySelector('.ts-mvp__list')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('tags pasted links as links, not guests, and adds them like any source', async () => {
    const onChange = await render();
    expect(row('pasted').querySelector('.ts-mvp__tag--guest')!.textContent).toBe('Link');
    expect(row('guest').querySelector('.ts-mvp__tag--guest')!.textContent).toBe('Guest');
    await act(async () => row('pasted').querySelector<HTMLButtonElement>('.ts-mvp__btn')!.click());
    expect(onChange).toHaveBeenCalledWith([
      { kind: 'stream', candidateId: 'host' },
      { kind: 'stream', candidateId: 'pasted' },
    ]);
  });

  it('keeps the home rail unchanged when no link label is supplied', async () => {
    await render(undefined, { link: undefined });
    expect(row('pasted').querySelector('.ts-mvp__tag')).toBeNull();
    expect(container.querySelector('.ts-mvp__listhead')!.nextElementSibling?.className).not.toContain('ts-mvp__link');
  });
});
