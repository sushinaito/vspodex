// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/components/i18n-provider';
import type { Locale } from '@/lib/i18n';

const mocks = vi.hoisted(() => ({ create: vi.fn(), remove: vi.fn(), time: vi.fn(), usage:vi.fn() }));
vi.mock('@/lib/usage/client',()=>({captureUsage:()=>mocks.usage}));
vi.mock('@/lib/usage/exposure',()=>({useUsageExposure:()=>{}}));
vi.mock('@/lib/actions/notes', () => ({ createNoteAction: mocks.create, deleteNoteAction: mocks.remove }));
vi.mock('./_description', () => ({ SEEK_EVENT: 'test-seek' }));
vi.mock('./_player-time', () => ({ getCurrentPlayerTime: mocks.time }));
import { NotesPanel } from './_notes';

let container: HTMLDivElement;
let root: Root;
let desktop: boolean;
let mediaListeners: Set<() => void>;
beforeEach(() => {
  vi.resetAllMocks(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  desktop = true;
  mediaListeners = new Set();
  vi.stubGlobal('matchMedia', () => ({
    get matches() { return desktop; },
    addEventListener: (_event: string, listener: () => void) => mediaListeners.add(listener),
    removeEventListener: (_event: string, listener: () => void) => mediaListeners.delete(listener),
  }));
  mocks.time.mockReturnValue(123.5);
  mocks.create.mockResolvedValue({ error: 'not displayed server text', reason: 'capacity' });
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); document.getElementById('watch-toolbar-slot')?.remove(); document.body.classList.remove('theater-mode'); vi.unstubAllGlobals(); });
async function render(locale: Locale = 'en') {
  await act(async () => root.render(<I18nProvider locale={locale}>
    <iframe title="existing player" src="about:blank" />
    <NotesPanel streamId="00000000-0000-4000-8000-000000000002" platform="youtube" streamStatus="live"
      signedIn initialNotes={[]} redirectTo="/watch/youtube/example" />
  </I18nProvider>));
  await act(async () => { container.querySelector<HTMLButtonElement>('.ts-watch-notes-trigger')!.click(); });
}
async function submit(text = 'Keep this note') {
  const textarea = document.querySelector<HTMLTextAreaElement>('textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(textarea,text);
    textarea.dispatchEvent(new Event('input',{ bubbles: true }));
  });
  await act(async () => { textarea.closest('form')!.dispatchEvent(new Event('submit',{ bubbles: true, cancelable: true })); });
  return textarea;
}
it.each<[Locale,string]>([['en','temporarily full'],['ja','保存領域'],['zh-Hant','儲存空間'],['zh-Hans','存储空间']])
('retains a refused draft and translates the capacity message for %s', async (locale, message) => {
  await render(locale); const player = container.querySelector('iframe');
  const textarea = await submit();
  expect(textarea.value).toBe('Keep this note'); expect(textarea.disabled).toBe(false);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(message);
  expect(document.querySelector('.ts-watch-notes-drawer__list')).toBeNull();
  expect(container.querySelector('iframe')).toBe(player);
  expect(mocks.usage).toHaveBeenCalledWith('notes','failed');
  expect(mocks.usage).not.toHaveBeenCalledWith('notes');
});
it('shows the configured account limit and keeps the draft', async () => {
  mocks.create.mockResolvedValue({ error: 'server text', reason: 'account', limit: 1000 });
  await render(); expect((await submit()).value).toBe('Keep this note');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('1000-note limit');
});
it('reconciles successful writes without resetting the player', async () => {
  mocks.create.mockResolvedValue({ id: 'saved', body: 'Keep this note', positionSeconds: 123, createdAt: '2026-09-12T00:00:00Z' });
  await render(); const player = container.querySelector('iframe');
  expect((await submit()).value).toBe('');
  expect(document.querySelector('.ts-watch-notes-drawer__list')?.textContent).toContain('Keep this note');
  expect(document.querySelector('[role="alert"]')).toBeNull(); expect(container.querySelector('iframe')).toBe(player);
  expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ body: 'Keep this note', positionSeconds: 123.5 }));
  expect(mocks.usage).toHaveBeenCalledWith('notes','attempted');
  expect(mocks.usage).toHaveBeenCalledWith('notes');
});
it('uses the generic translated message for a transport/database exception', async () => {
  mocks.create.mockRejectedValue(new Error('internal database detail'));
  await render(); expect((await submit()).value).toBe('Keep this note');
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("Couldn't save the note. Please try again.");
});

it('keeps the notes trigger in the video action row, not the header slot, and keeps its draft across reopening', async () => {
  const slot = document.createElement('div');
  slot.id = 'watch-toolbar-slot';
  document.body.appendChild(slot);
  await act(async () => root.render(<I18nProvider locale="en">
    <NotesPanel streamId="stream" platform="youtube" streamStatus="live" signedIn initialNotes={[]} redirectTo="/watch/youtube/example" />
  </I18nProvider>));
  expect(slot.querySelector('button')).toBeNull();
  const button = container.querySelector<HTMLButtonElement>('.ts-watch-notes-trigger')!;
  expect(button.textContent).toBe('My notes');
  expect(document.querySelectorAll('.ts-watch-notes-trigger')).toHaveLength(1);
  await act(async () => button.click());
  expect(document.querySelector('#watch-notes-drawer')).not.toBeNull();
  const textarea = await submit('Keep my multiview draft');
  await act(async () => button.click());
  expect(button.getAttribute('aria-expanded')).toBe('false');
  await act(async () => button.click());
  expect(textarea.value).toBe('Keep my multiview draft');
  slot.remove();
});

it('keeps one reachable trigger and the same draft, drawer and player across focused layouts and mobile', async () => {
  const slot = document.createElement('div');
  slot.id = 'watch-toolbar-slot';
  document.body.appendChild(slot);
  await render();
  const player = container.querySelector('iframe');
  const drawer = document.querySelector('#watch-notes-drawer');
  const textarea = await submit('Keep my layout draft');

  // Both theater and active multi-view apply this shared layout class.
  await act(async () => { document.body.classList.add('theater-mode'); });
  const headerButton = slot.querySelector<HTMLButtonElement>('.ts-watch-notes-trigger');
  // In the header it matches the layout switch beside it: an icon-only
  // option in its own segmented group, named by aria-label and title.
  expect(headerButton?.closest('.ts-watch-layout')).not.toBeNull();
  expect(headerButton?.classList.contains('ts-watch-layout__option')).toBe(true);
  expect(headerButton?.classList.contains('ts-watch-action')).toBe(false);
  expect(headerButton?.textContent).toBe('');
  expect(headerButton?.getAttribute('aria-label')).toBe('My notes');
  expect(headerButton?.getAttribute('title')).toBe('My notes');
  expect(container.querySelector('.ts-watch-notes-trigger')).toBeNull();
  expect(document.querySelectorAll('.ts-watch-notes-trigger')).toHaveLength(1);
  await act(async () => headerButton!.click());
  expect(headerButton!.getAttribute('aria-expanded')).toBe('false');
  await act(async () => headerButton!.click());

  // The site header is hidden on mobile, even when theater is remembered.
  await act(async () => { desktop = false; mediaListeners.forEach((listener) => listener()); });
  expect(container.querySelector('.ts-watch-notes-trigger')).not.toBeNull();
  expect(slot.querySelector('.ts-watch-notes-trigger')).toBeNull();
  await act(async () => { desktop = true; mediaListeners.forEach((listener) => listener()); });
  expect(slot.querySelector('.ts-watch-notes-trigger')).not.toBeNull();
  await act(async () => { document.body.classList.remove('theater-mode'); });
  // Back in the video action row it keeps the labelled pill of that row.
  const inlineButton = container.querySelector<HTMLButtonElement>('.ts-watch-notes-trigger');
  expect(inlineButton?.classList.contains('ts-watch-action')).toBe(true);
  expect(inlineButton?.textContent).toBe('My notes');
  expect(document.querySelectorAll('.ts-watch-notes-trigger')).toHaveLength(1);
  expect(document.querySelector('#watch-notes-drawer')).toBe(drawer);
  expect(document.querySelector('textarea')).toBe(textarea);
  expect(textarea.value).toBe('Keep my layout draft');
  expect(container.querySelector('iframe')).toBe(player);
});

it('shows the note count in the header the way multi-view shows its window count', async () => {
  const slot = document.createElement('div');
  slot.id = 'watch-toolbar-slot';
  document.body.appendChild(slot);
  document.body.classList.add('theater-mode');
  const notes = [
    { id: 'n1', body: 'one', positionSeconds: 10, createdAt: '2026-11-22T00:00:00.000Z' },
    { id: 'n2', body: 'two', positionSeconds: null, createdAt: '2026-11-22T00:01:00.000Z' },
  ];
  await act(async () => root.render(<I18nProvider locale="en">
    <NotesPanel streamId="00000000-0000-4000-8000-000000000002" platform="youtube" streamStatus="live"
      signedIn initialNotes={notes} redirectTo="/watch/youtube/example" />
  </I18nProvider>));
  const headerButton = slot.querySelector<HTMLButtonElement>('.ts-watch-notes-trigger')!;
  expect(headerButton.querySelector('.ts-watch-layout__count')?.textContent).toBe('2');
  expect(headerButton.querySelector('.ts-watch-notes-trigger__badge')).toBeNull();
  expect(headerButton.getAttribute('aria-label')).toBe('My notes');
  await act(async () => headerButton.click());
  expect(headerButton.getAttribute('aria-expanded')).toBe('true');
});

it('falls back inline when theater is active without a header slot', async () => {
  document.body.classList.add('theater-mode');
  await render();
  expect(container.querySelector('.ts-watch-notes-trigger')).not.toBeNull();
  expect(document.querySelectorAll('.ts-watch-notes-trigger')).toHaveLength(1);
});

it('asks before deleting a note, and keeps it when the viewer cancels', async () => {
  const note = { id: 'n1', body: 'Keep me', positionSeconds: 42, createdAt: '2026-09-12T00:00:00Z' };
  await act(async () => root.render(<I18nProvider locale="en">
    <NotesPanel streamId="stream" platform="youtube" streamStatus="ended" signedIn initialNotes={[note]} redirectTo="/watch/youtube/example" />
  </I18nProvider>));
  await act(async () => { container.querySelector<HTMLButtonElement>('.ts-watch-notes-trigger')!.click(); });
  const confirm = vi.fn(() => false);
  vi.stubGlobal('confirm', confirm);
  const del = () => document.querySelector<HTMLButtonElement>('.ts-watch-notes-drawer__delete')!;
  await act(async () => del().click());
  expect(confirm).toHaveBeenCalledWith('Delete this note? This cannot be undone.');
  expect(mocks.remove).not.toHaveBeenCalled();
  expect(document.querySelector('.ts-watch-notes-drawer__list')?.textContent).toContain('Keep me');

  confirm.mockReturnValue(true);
  mocks.remove.mockResolvedValue(undefined);
  await act(async () => del().click());
  expect(mocks.remove).toHaveBeenCalledWith('n1');
});
