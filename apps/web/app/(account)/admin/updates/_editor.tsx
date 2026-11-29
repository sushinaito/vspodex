'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, useTransition } from 'react';
import type { Locale } from '@/lib/i18n';
import { deleteReleaseNoteAction, saveReleaseNoteAction } from '@/lib/release-notes/actions';
import { EDITING_DISABLED, MAX_ITEMS, MAX_LINKS, RELEASE_KINDS, type ReleaseItem, type ReleaseItemKind } from '@/lib/release-notes/model';

type Status = 'draft' | 'published';
type Initial = { id?: string; releaseDate: string; status: Status; items: ReleaseItem[] };

/** Editing order: the site default first. Any one language is enough. */
const TABS: { locale: Locale; label: string }[] = [
  { locale: 'zh-Hant', label: '繁中' },
  { locale: 'ja', label: '日本語' },
  { locale: 'en', label: 'English' },
  { locale: 'zh-Hans', label: '简中' },
];
const KIND_LABEL: Record<ReleaseItemKind, string> = { new: 'New', improved: 'Improved', fixed: 'Fixed' };

/**
 * Editor-only fields: `key` for React, `compareKey` identifying the current
 * screenshot pair so a late upload can't land in a removed or newer pair.
 */
type DraftItem = ReleaseItem & { key: string; compareKey?: string };

const field =
  'w-full rounded-md border border-[hsl(var(--border))] bg-transparent px-3 py-2 text-sm focus:border-[var(--ts-ink)] focus:outline-[var(--ts-ink)]';
const smallButton =
  'rounded-md border border-[hsl(var(--border))] px-2 py-1 text-xs hover:bg-[hsl(var(--muted))] disabled:opacity-40';

const newKey = () => crypto.randomUUID();

/** Drop the editor-only React key before sending an item to the server. */
function stripKey(item: DraftItem): ReleaseItem {
  const copy: Partial<DraftItem> = { ...item };
  delete copy.key;
  delete copy.compareKey;
  return copy as ReleaseItem;
}

export function ReleaseEditor({ initial, editable }: { initial: Initial; editable: boolean }) {
  const router = useRouter();
  const [id, setId] = useState(initial.id);
  const [status, setStatus] = useState<Status>(initial.status);
  const [releaseDate, setReleaseDate] = useState(initial.releaseDate);
  const [items, setItems] = useState<DraftItem[]>(() =>
    initial.items.map((item) => ({ ...item, key: newKey(), compareKey: item.compare ? newKey() : undefined })),
  );
  // False once the editor unmounts: late action results must not touch the page.
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  /** Still mounted and still on the route where an async action started. */
  const ownsRoute = (path: string) => alive.current && window.location.pathname === path;
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [dirty, setDirty] = useState(false);
  const [uploading, setUploading] = useState(0);
  const [pending, startTransition] = useTransition();

  // Bumped on every edit, so a save can tell whether newer edits arrived
  // while it was in flight (inputs stay editable during a save).
  const revision = useRef(0);
  const markDirty = () => {
    revision.current += 1;
    setDirty(true);
  };

  useEffect(() => {
    if (!dirty) return;
    // Document exits (reload, tab close, external links).
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    // In-app <Link> navigations never unload the document, so ask here too.
    // Capture phase runs before Next's own link handler.
    const guardLinks = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const anchor = (e.target as Element | null)?.closest?.('a[href]');
      if (!(anchor instanceof HTMLAnchorElement) || anchor.target === '_blank' || anchor.hasAttribute('download')) return;
      if (new URL(anchor.href, window.location.href).origin !== window.location.origin) return;
      if (!window.confirm('You have unsaved changes. Leave this page anyway?')) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener('beforeunload', warn);
    document.addEventListener('click', guardLinks, true);
    return () => {
      window.removeEventListener('beforeunload', warn);
      document.removeEventListener('click', guardLinks, true);
    };
  }, [dirty]);

  const update = (key: string, patch: (item: DraftItem) => DraftItem) => {
    setItems((prev) => prev.map((item) => (item.key === key ? patch(item) : item)));
    markDirty();
  };
  const move = (index: number, delta: number) => {
    setItems((prev) => {
      const next = [...prev];
      const [item] = next.splice(index, 1);
      next.splice(index + delta, 0, item!);
      return next;
    });
    markDirty();
  };

  const save = (publish: boolean) => {
    setMessage(null);
    const submitted = revision.current;
    const startPath = window.location.pathname;
    startTransition(async () => {
      let result;
      try {
        result = await saveReleaseNoteAction({ id, releaseDate, publish, items: items.map(stripKey) });
      } catch {
        setMessage({ ok: false, text: 'Save failed (network or server error). Your edits are still here; try again.' });
        return;
      }
      if (!result.ok) {
        setMessage({ ok: false, text: result.error });
        return;
      }
      const newerEdits = revision.current !== submitted;
      if (!newerEdits) setDirty(false);
      setStatus(publish ? 'published' : 'draft');
      const done = publish ? 'Published. /updates refreshes within a few minutes.' : 'Saved as draft.';
      setMessage({ ok: true, text: newerEdits ? `${done} Edits made while saving are not saved yet.` : done });
      if (!id) {
        setId(result.id);
        // Swap the URL without remounting, so the confirmation stays visible —
        // unless the administrator already left (the save itself still stands).
        if (ownsRoute(startPath)) window.history.replaceState(null, '', `/admin/updates/${result.id}`);
      }
    });
  };

  const remove = () => {
    if (!id || !window.confirm(`Delete the ${releaseDate} release? This cannot be undone.`)) return;
    const startPath = window.location.pathname;
    startTransition(async () => {
      try {
        const result = await deleteReleaseNoteAction(id);
        if (!result.ok) return setMessage({ ok: false, text: result.error });
      } catch {
        return setMessage({ ok: false, text: 'Delete failed (network or server error). Try again.' });
      }
      setDirty(false);
      if (ownsRoute(startPath)) router.push('/admin/updates');
    });
  };

  const busy = pending || uploading > 0 || !editable;

  return (
    <div className="space-y-5">
      {!editable ? (
        <p role="note" className="rounded-md border border-amber-500/40 p-3 text-sm text-amber-600 dark:text-amber-400">
          {EDITING_DISABLED}
        </p>
      ) : null}
      <div className="flex flex-wrap items-end gap-4">
        <label className="text-sm font-medium">
          <span className="mb-1 block">Release date (JST)</span>
          <input
            type="date"
            value={releaseDate}
            onChange={(e) => { setReleaseDate(e.target.value); markDirty(); }}
            className={field}
          />
        </label>
        <span className="pb-2 text-sm text-[hsl(var(--muted-foreground))]">
          Status: <strong>{status === 'published' ? 'Published' : 'Draft'}</strong>
          {dirty ? ' · unsaved changes' : ''}
        </span>
      </div>

      <ol className="space-y-4">
        {items.map((item, index) => (
          <ItemCard
            key={item.key}
            item={item}
            index={index}
            count={items.length}
            onChange={(patch) => update(item.key, patch)}
            onMove={(delta) => move(index, delta)}
            onRemove={() => { setItems((prev) => prev.filter((i) => i.key !== item.key)); markDirty(); }}
            onUploading={(delta) => setUploading((n) => n + delta)}
          />
        ))}
      </ol>

      <button
        type="button"
        disabled={items.length >= MAX_ITEMS}
        onClick={() => { setItems((prev) => [...prev, { key: newKey(), kind: 'new', text: {} }]); markDirty(); }}
        className="w-full rounded-lg border border-dashed border-[hsl(var(--border))] py-3 text-sm text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] disabled:opacity-40"
      >
        + Add item
      </button>

      <div className="sticky bottom-0 flex flex-wrap items-center gap-2 border-t border-[hsl(var(--border))] bg-[var(--ts-bg)] py-3">
        <button
          type="button"
          disabled={busy}
          onClick={() => save(true)}
          className="rounded-md bg-[var(--ts-accent)] px-4 py-2 text-sm font-medium text-[var(--ts-accent-on)] hover:underline underline-offset-4 disabled:opacity-60"
        >
          {status === 'published' ? 'Update' : 'Publish'}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => save(false)}
          className="rounded-md border border-[hsl(var(--border))] px-4 py-2 text-sm hover:bg-[hsl(var(--muted))] disabled:opacity-60"
        >
          {status === 'published' ? 'Unpublish (save as draft)' : 'Save draft'}
        </button>
        {id ? (
          <button type="button" disabled={busy} onClick={remove} className="px-3 py-2 text-sm text-rose-600 hover:underline disabled:opacity-60">
            Delete
          </button>
        ) : null}
        {status === 'published' ? (
          <Link href={`/updates#${releaseDate}`} target="_blank" className="ml-auto text-sm ts-link">
            View on site ↗
          </Link>
        ) : null}
        {uploading > 0 ? <span className="text-sm text-[hsl(var(--muted-foreground))]">Uploading…</span> : null}
      </div>

      {message ? (
        <div
          role="status"
          className={`rounded-md border p-3 text-sm ${
            message.ok ? 'border-emerald-500/40 text-emerald-600 dark:text-emerald-400' : 'border-rose-500/40 text-rose-600 dark:text-rose-400'
          }`}
        >
          {message.text}
        </div>
      ) : null}
    </div>
  );
}

function ItemCard({
  item,
  index,
  count,
  onChange,
  onMove,
  onRemove,
  onUploading,
}: {
  item: DraftItem;
  index: number;
  count: number;
  onChange: (patch: (item: DraftItem) => DraftItem) => void;
  onMove: (delta: number) => void;
  onRemove: () => void;
  onUploading: (delta: number) => void;
}) {
  const [lang, setLang] = useState<Locale>('zh-Hant');
  const links = item.links ?? [];

  return (
    <li className="space-y-3 rounded-lg border border-[hsl(var(--border))] p-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-xs text-[hsl(var(--muted-foreground))]">#{index + 1}</span>
        <select
          value={item.kind}
          onChange={(e) => onChange((i) => ({ ...i, kind: e.target.value as ReleaseItemKind }))}
          className="rounded-md border border-[hsl(var(--border))] bg-transparent px-2 py-1 text-sm"
          aria-label="Kind"
        >
          {RELEASE_KINDS.map((kind) => (
            <option key={kind} value={kind}>{KIND_LABEL[kind]}</option>
          ))}
        </select>
        <div className="ml-auto flex gap-1">
          <button type="button" className={smallButton} disabled={index === 0} onClick={() => onMove(-1)} aria-label="Move up">↑</button>
          <button type="button" className={smallButton} disabled={index === count - 1} onClick={() => onMove(1)} aria-label="Move down">↓</button>
          <button type="button" className={`${smallButton} text-rose-600`} onClick={onRemove}>Remove</button>
        </div>
      </div>

      <div role="tablist" aria-label="Language" className="flex flex-wrap gap-1">
        {TABS.map((tab) => (
          <button
            key={tab.locale}
            type="button"
            role="tab"
            aria-selected={lang === tab.locale}
            onClick={() => setLang(tab.locale)}
            className={`rounded-md px-2.5 py-1 text-xs ${
              lang === tab.locale ? 'bg-[hsl(var(--muted))] font-semibold' : 'text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]'
            }`}
          >
            {tab.label}
            {item.text[tab.locale]?.trim() ? <span className="ml-1 text-[var(--ts-accent)]">●</span> : null}
          </button>
        ))}
        <span className="self-center pl-2 text-xs text-[hsl(var(--muted-foreground))]">
          Any one language is enough; blank ones fall back to another.
        </span>
      </div>
      <textarea
        value={item.text[lang] ?? ''}
        onChange={(e) => onChange((i) => ({ ...i, text: { ...i.text, [lang]: e.target.value } }))}
        rows={2}
        maxLength={600}
        placeholder={`What changed (${TABS.find((t) => t.locale === lang)?.label})`}
        className={field}
      />

      <div className="space-y-2">
        {links.map((link, li) => (
          <div key={li} className="flex flex-wrap gap-2">
            <input
              value={link.href}
              onChange={(e) =>
                onChange((i) => ({ ...i, links: (i.links ?? []).map((l, k) => (k === li ? { ...l, href: e.target.value } : l)) }))
              }
              placeholder="/watch/youtube/VIDEO_ID"
              className={`${field} sm:w-64 font-mono`}
              aria-label="Link path"
            />
            <input
              value={link.label[lang] ?? ''}
              onChange={(e) =>
                onChange((i) => ({
                  ...i,
                  links: (i.links ?? []).map((l, k) => (k === li ? { ...l, label: { ...l.label, [lang]: e.target.value } } : l)),
                }))
              }
              placeholder={`Link text (${TABS.find((t) => t.locale === lang)?.label})`}
              className={`${field} flex-1`}
              aria-label="Link text"
            />
            <button
              type="button"
              className={smallButton}
              onClick={() => onChange((i) => ({ ...i, links: (i.links ?? []).filter((_, k) => k !== li) }))}
            >
              ✕
            </button>
          </div>
        ))}
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={smallButton}
            disabled={links.length >= MAX_LINKS}
            onClick={() => onChange((i) => ({ ...i, links: [...(i.links ?? []), { href: '', label: {} }] }))}
          >
            + Link
          </button>
          {!item.compare ? (
            <button type="button" className={smallButton} onClick={() => onChange((i) => ({ ...i, compare: { before: '', after: '' }, compareKey: newKey() }))}>
              + Before / after screenshots
            </button>
          ) : null}
        </div>
      </div>

      {item.compare ? (
        <div className="grid gap-3 sm:grid-cols-2">
          {(['before', 'after'] as const).map((side) => (
            <ImageSlot
              key={side}
              label={side === 'before' ? 'Before' : 'After'}
              src={item.compare![side]}
              token={item.compareKey}
              onUploading={onUploading}
              onChange={(src, token) =>
                // Only the pair the upload started for; a removed/replaced pair ignores it.
                onChange((i) => (i.compare && i.compareKey === token ? { ...i, compare: { ...i.compare, [side]: src } } : i))
              }
            />
          ))}
          <button
            type="button"
            className={`${smallButton} sm:col-span-2 justify-self-start`}
            onClick={() => onChange((i) => ({ ...i, compare: undefined, compareKey: undefined }))}
          >
            Remove screenshots
          </button>
        </div>
      ) : null}
    </li>
  );
}

function ImageSlot({
  label,
  src,
  token,
  onChange,
  onUploading,
}: {
  label: string;
  src: string;
  /** Identifies the screenshot pair this slot belongs to (see DraftItem). */
  token: string | undefined;
  onChange: (src: string, token: string | undefined) => void;
  onUploading: (delta: number) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const pick = async (file: File | undefined) => {
    if (!file) return;
    const startedFor = token;
    setError(null);
    setBusy(true);
    onUploading(1);
    try {
      const webp = await toWebp(file);
      const body = new FormData();
      body.append('file', webp, 'screenshot.webp');
      const res = await fetch('/api/admin/updates/image', { method: 'POST', body });
      const json = (await res.json().catch(() => ({}))) as { url?: string; error?: string };
      if (!res.ok || !json.url) throw new Error(json.error ?? `Upload failed (${res.status}).`);
      onChange(json.url, startedFor);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Upload failed.');
    } finally {
      setBusy(false);
      onUploading(-1);
      if (input.current) input.current.value = '';
    }
  };

  return (
    <div className="space-y-1.5">
      <div className="text-xs font-medium">{label}</div>
      <button
        type="button"
        onClick={() => input.current?.click()}
        disabled={busy}
        className="block w-full overflow-hidden rounded-md border border-dashed border-[hsl(var(--border))] hover:bg-[hsl(var(--muted))]"
        style={{ aspectRatio: '8 / 5' }}
      >
        {src ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={src} alt={label} className="h-full w-full object-cover object-top" />
        ) : (
          <span className="text-xs text-[hsl(var(--muted-foreground))]">{busy ? 'Uploading…' : 'Choose image'}</span>
        )}
      </button>
      <input ref={input} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => pick(e.target.files?.[0])} />
      {error ? <p className="text-xs text-rose-600">{error}</p> : null}
    </div>
  );
}

const MAX_WIDTH = 1600;
const MAX_BYTES = 1_536 * 1024;

/** Shrink to ≤1600px wide and encode WebP in the browser; the server never transcodes. */
async function toWebp(file: File): Promise<Blob> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, MAX_WIDTH / bitmap.width);
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  for (const quality of [0.85, 0.75, 0.6]) {
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/webp', quality));
    if (!blob || blob.type !== 'image/webp') {
      throw new Error('This browser cannot create WebP images. Please use Chrome, Edge or Firefox.');
    }
    if (blob.size <= MAX_BYTES) return blob;
  }
  throw new Error('Image is still over 1.5 MB after compression. Crop it and try again.');
}
