'use client';

import { useState, useTransition } from 'react';
import {
  approveExternalStreamerAction,
  rejectExternalStreamerAction,
  updateExternalStreamerAction,
} from '@/lib/actions/external-streamers';

interface Row {
  id: string;
  rawName: string;
  displayName: string | null;
  platform: string | null;
  channelUrl: string | null;
  platformHandle: string | null;
  platformChannelId: string | null;
  avatarUrl: string | null;
  reviewStatus: 'pending' | 'approved' | 'rejected';
  createdAt: Date;
  firstSeenStreamId: string | null;
  firstSeenVideoId: string | null;
  firstSeenPlatform: 'youtube' | 'twitch' | null;
  firstSeenTitle: string | null;
  firstSeenHost: string | null;
  mentionCount: number;
}

const statusStyles: Record<Row['reviewStatus'], string> = {
  pending: 'bg-amber-100 text-amber-800',
  approved: 'bg-emerald-100 text-emerald-800',
  rejected: 'bg-rose-100 text-rose-800',
};

const platformBadge: Record<string, string> = {
  youtube: 'bg-red-600 text-white',
  twitch: 'bg-purple-600 text-white',
};

export function ExternalStreamerRow({ row }: { row: Row }) {
  const [pending, startTransition] = useTransition();
  // displayName / avatarUrl editable inline. Default-init to the existing
  // values so the reviewer can approve-as-is when the captured rawName is
  // already a usable label.
  const [displayName, setDisplayName] = useState(row.displayName ?? row.rawName);
  const [avatarUrl, setAvatarUrl] = useState(row.avatarUrl ?? '');

  const watchHref = row.firstSeenPlatform && row.firstSeenVideoId
    ? `/watch/${row.firstSeenPlatform}/${row.firstSeenVideoId}`
    : null;

  return (
    <li className="rounded-md border border-[hsl(var(--border))] p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          {avatarUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={avatarUrl}
              alt=""
              className="h-10 w-10 rounded-full"
              referrerPolicy="no-referrer"
              loading="lazy"
            />
          ) : (
            <div className="flex h-10 w-10 items-center justify-center rounded-full bg-[hsl(var(--muted))] text-xs text-[hsl(var(--muted-foreground))]">
              ?
            </div>
          )}
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="font-medium">{row.displayName ?? row.rawName}</span>
              {row.platform && (
                <span
                  className={`rounded px-1.5 py-0.5 text-[10px] font-bold uppercase ${
                    platformBadge[row.platform] ?? 'bg-[hsl(var(--muted))]'
                  }`}
                >
                  {row.platform}
                </span>
              )}
              <span className={`rounded px-2 py-0.5 text-xs font-medium ${statusStyles[row.reviewStatus]}`}>
                {row.reviewStatus}
              </span>
              {row.mentionCount > 1 && (
                <span className="text-xs text-[hsl(var(--muted-foreground))]">
                  · seen in {row.mentionCount} streams
                </span>
              )}
            </div>
            <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-[hsl(var(--muted-foreground))]">
              {row.platformHandle && <span>@{row.platformHandle}</span>}
              {row.platformChannelId && <span className="font-mono">{row.platformChannelId}</span>}
              {row.channelUrl && (
                <a
                  href={row.channelUrl}
                  target="_blank"
                  rel="noopener noreferrer nofollow"
                  className="text-[var(--ts-accent-text)] hover:underline"
                >
                  {row.channelUrl} ↗
                </a>
              )}
            </div>
            {watchHref && (
              <div className="text-xs text-[hsl(var(--muted-foreground))]">
                first seen on{' '}
                <a href={watchHref} className="text-[var(--ts-accent-text)] hover:underline">
                  {row.firstSeenHost ?? 'a stream'}
                </a>
                {row.firstSeenTitle && (
                  <span className="ml-1 italic">— {row.firstSeenTitle.slice(0, 80)}</span>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
      {row.reviewStatus !== 'rejected' && (
        <div className="mt-3 grid gap-2 sm:grid-cols-2">
          <label className="text-xs">
            <span className="block text-[hsl(var(--muted-foreground))]">Display name</span>
            <input
              type="text"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder={row.rawName}
              className="mt-1 w-full rounded border border-[hsl(var(--border))] bg-transparent px-2 py-1 text-sm"
              disabled={pending}
            />
          </label>
          <label className="text-xs">
            <span className="block text-[hsl(var(--muted-foreground))]">Avatar URL (optional)</span>
            <input
              type="url"
              value={avatarUrl}
              onChange={(e) => setAvatarUrl(e.target.value)}
              placeholder="https://yt3.googleusercontent.com/…"
              className="mt-1 w-full rounded border border-[hsl(var(--border))] bg-transparent px-2 py-1 text-sm"
              disabled={pending}
            />
          </label>
        </div>
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        {row.reviewStatus !== 'approved' && (
          <button
            type="button"
            disabled={pending}
            onClick={() =>
              startTransition(() =>
                void approveExternalStreamerAction(row.id, { displayName, avatarUrl }),
              )
            }
            className="rounded border border-emerald-300 bg-emerald-50 px-3 py-1.5 text-xs font-medium text-emerald-800 hover:bg-emerald-100 disabled:opacity-50"
          >
            Approve
          </button>
        )}
        {row.reviewStatus === 'approved' && (
          <button
            type="button"
            disabled={pending}
            onClick={() =>
              startTransition(() =>
                void updateExternalStreamerAction(row.id, { displayName, avatarUrl }),
              )
            }
            className="rounded border border-[var(--ts-accent)] bg-[var(--ts-accent-soft)] px-3 py-1.5 text-xs font-medium text-[var(--ts-accent-text)] hover:bg-[var(--ts-accent-soft)] disabled:opacity-50"
          >
            Save
          </button>
        )}
        {row.reviewStatus !== 'rejected' && (
          <button
            type="button"
            disabled={pending}
            onClick={() => startTransition(() => void rejectExternalStreamerAction(row.id))}
            className="rounded border border-rose-300 bg-rose-50 px-3 py-1.5 text-xs font-medium text-rose-800 hover:bg-rose-100 disabled:opacity-50"
          >
            Reject
          </button>
        )}
      </div>
    </li>
  );
}
