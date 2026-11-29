// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OpenPost, PostTile } from './_post-reader';

vi.mock('@/components/quick-share-button', () => ({ QuickShareButton: () => null }));

/**
 * Failure modes for `#item-<id>` readers (PR #1672 review round 1):
 * 1. Moving the fragment from one post to another on the same page must leave
 *    only the targeted reader open, so going back to the first post shows it
 *    on top instead of under the second.
 * 2. Closing a reader the fragment named clears that fragment, so the address
 *    no longer points at a closed reader; a fragment naming something else is
 *    left alone.
 */
const proto = HTMLDialogElement.prototype as { showModal?: () => void; close?: () => void };
const original = { showModal: proto.showModal, close: proto.close, scroll: Element.prototype.scrollIntoView };
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // jsdom has no modal dialog support; model open/close and the close event.
  proto.showModal = function (this: HTMLDialogElement) { this.setAttribute('open', ''); };
  proto.close = function (this: HTMLDialogElement) {
    if (!this.hasAttribute('open')) return;
    this.removeAttribute('open');
    this.dispatchEvent(new Event('close'));
  };
  Element.prototype.scrollIntoView = () => {};
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  proto.showModal = original.showModal;
  proto.close = original.close;
  Element.prototype.scrollIntoView = original.scroll;
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

async function renderPosts() {
  await act(async () => root.render(
    <>
      <PostTile itemId="a" className="tile" title="A" closeLabel="Close" tile={<OpenPost>A body</OpenPost>} more={null} />
      <PostTile itemId="b" className="tile" title="B" closeLabel="Close" tile={<OpenPost>B body</OpenPost>} more={null} />
    </>,
  ));
}
function openReaders() {
  return [...host.querySelectorAll('dialog')].filter((d) => d.open).map((d) => d.getAttribute('aria-label'));
}
async function goToHash(hash: string) {
  await act(async () => {
    window.location.hash = hash;
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

it('keeps only the reader the fragment names open as it moves between posts', async () => {
  window.history.replaceState(null, '', '/events#item-a');
  await renderPosts();
  expect(openReaders()).toEqual(['A']);
  await goToHash('#item-b');
  expect(openReaders()).toEqual(['B']);
  await goToHash('#item-a');
  expect(openReaders()).toEqual(['A']);
});

it('clears the fragment when the reader it names is closed', async () => {
  window.history.replaceState(null, '', '/events?tab=latest#item-a');
  await renderPosts();
  await act(async () => host.querySelector<HTMLButtonElement>('dialog[open] .ts-md-reader__close')!.click());
  expect(openReaders()).toEqual([]);
  expect(window.location.hash).toBe('');
  expect(window.location.pathname + window.location.search).toBe('/events?tab=latest');
});

it('leaves a fragment that names something else when a reader closes', async () => {
  window.history.replaceState(null, '', '/events#page=2');
  await renderPosts();
  await act(async () => host.querySelector<HTMLButtonElement>('article .ts-md-post__open')!.click());
  expect(openReaders()).toEqual(['A']);
  await act(async () => host.querySelector<HTMLButtonElement>('dialog[open] .ts-md-reader__close')!.click());
  expect(openReaders()).toEqual([]);
  expect(window.location.hash).toBe('#page=2');
});
