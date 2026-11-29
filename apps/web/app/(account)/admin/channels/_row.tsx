'use client';

import { useTransition } from 'react';
import {
  approveChannelAction,
  rejectChannelAction,
  setChannelActiveAction,
} from '@/lib/actions/channels';

interface Row {
  id: string;
  slug: string;
  displayName: string;
  reviewStatus: 'pending' | 'approved' | 'rejected';
  isActive: boolean;
  avatarUrl: string | null;
  primaryPlatform: 'youtube' | 'twitch';
  platformChannelId: string | null;
  platformHandle: string | null;
}

const statusStyles: Record<Row['reviewStatus'], string> = {
  pending: 'bg-amber-100 text-amber-800',
  approved: 'bg-emerald-100 text-emerald-800',
  rejected: 'bg-rose-100 text-rose-800',
};

export function ChannelRow({ row }: { row: Row }) {
  const [pending, startTransition] = useTransition();
  return (
    <tr className="border-b border-[hsl(var(--border))]">
      <td className="py-2 pr-2">
        <div className="flex items-center gap-2">
          {row.avatarUrl && (
            <img src={row.avatarUrl} alt="" className="h-8 w-8 rounded-full" referrerPolicy="no-referrer" />
          )}
          <div className="flex flex-col">
            <a href={`/channel/${row.slug}`} className="font-medium hover:text-[var(--ts-accent-text)]">
              {row.displayName}
            </a>
            <span className="text-xs text-[hsl(var(--muted-foreground))]">
              {row.platformHandle ?? row.platformChannelId}
            </span>
          </div>
        </div>
      </td>
      <td className="py-2 px-2 capitalize">{row.primaryPlatform}</td>
      <td className="py-2 px-2">
        <span className={`rounded px-2 py-0.5 text-xs font-medium ${statusStyles[row.reviewStatus]}`}>
          {row.reviewStatus}
        </span>
      </td>
      <td className="py-2 px-2">
        <label className="inline-flex items-center gap-2">
          <input
            type="checkbox"
            checked={row.isActive}
            disabled={pending}
            onChange={(e) =>
              startTransition(() => {
                void setChannelActiveAction(row.id, e.target.checked);
              })
            }
          />
        </label>
      </td>
      <td className="py-2 px-2">
        {row.reviewStatus !== 'approved' && (
          <button
            type="button"
            disabled={pending}
            onClick={() => startTransition(() => void approveChannelAction(row.id))}
            className="mr-2 rounded border border-emerald-300 bg-emerald-50 px-2 py-1 text-xs text-emerald-800 hover:bg-emerald-100 disabled:opacity-50"
          >
            Approve
          </button>
        )}
        {row.reviewStatus !== 'rejected' && (
          <button
            type="button"
            disabled={pending}
            onClick={() => startTransition(() => void rejectChannelAction(row.id))}
            className="rounded border border-rose-300 bg-rose-50 px-2 py-1 text-xs text-rose-800 hover:bg-rose-100 disabled:opacity-50"
          >
            Reject
          </button>
        )}
      </td>
    </tr>
  );
}
