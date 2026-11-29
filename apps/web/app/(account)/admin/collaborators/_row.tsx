'use client';

import { useTransition } from 'react';
import {
  approveAsRosterAction,
  approveAsExternalAction,
  rejectCollaboratorAction,
} from '@/lib/actions/collaborators';
import type { CollabQueueRow } from './page';

const statusStyles: Record<CollabQueueRow['reviewStatus'], string> = {
  pending: 'bg-amber-100 text-amber-800',
  approved: 'bg-emerald-100 text-emerald-800',
  rejected: 'bg-rose-100 text-rose-800',
};

export function CollaboratorRow({ row }: { row: CollabQueueRow }) {
  const [pending, startTransition] = useTransition();

  // Roster candidates are pg_trgm scores against display_name + slug +
  // x_handle + aliases. Score >= 0.4 was the auto-accept threshold the
  // worker uses; we show top-3 regardless so the admin can still pick a
  // lower-scoring match when context makes it obvious.
  const watchHref = `/watch/${row.streamPlatform}/${row.videoId}`;

  return (
    <li className="rounded-md border border-[hsl(var(--border))] p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <span className="font-display text-lg">{row.rawName}</span>
            <span className={`rounded px-2 py-0.5 text-xs font-medium ${statusStyles[row.reviewStatus]}`}>
              {row.reviewStatus}
            </span>
            <span className="text-xs text-[hsl(var(--muted-foreground))]">
              · LLM conf {row.confidence.toFixed(2)}
            </span>
          </div>
          <div className="text-xs text-[hsl(var(--muted-foreground))]">
            from{' '}
            <a href={watchHref} className="text-[var(--ts-accent-text)] hover:underline">
              {row.hostName}
            </a>
            <span className="ml-1 italic">— {row.streamTitle.slice(0, 100)}</span>
          </div>
        </div>
      </div>
      {row.reviewStatus === 'pending' && (
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <CandidateGroup
            title="Match to roster member"
            candidates={row.rosterCandidates}
            disabled={pending}
            emptyHint="No roster member scored above zero."
            onPick={(channelId) =>
              startTransition(() => void approveAsRosterAction(row.id, channelId))
            }
          />
          <CandidateGroup
            title="Match to existing external streamer"
            candidates={row.externalCandidates}
            disabled={pending}
            emptyHint="No existing external streamer matches this name."
            onPick={(externalId) =>
              startTransition(() => void approveAsExternalAction(row.id, externalId))
            }
          />
        </div>
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        {row.reviewStatus !== 'rejected' && (
          <button
            type="button"
            disabled={pending}
            onClick={() =>
              startTransition(() => void rejectCollaboratorAction(row.id))
            }
            className="rounded border border-rose-300 bg-rose-50 px-3 py-1.5 text-xs font-medium text-rose-800 hover:bg-rose-100 disabled:opacity-50"
          >
            Reject (not a real person)
          </button>
        )}
      </div>
    </li>
  );
}

function CandidateGroup({
  title,
  candidates,
  disabled,
  emptyHint,
  onPick,
}: {
  title: string;
  candidates: { id: string; label: string; score: number }[];
  disabled: boolean;
  emptyHint: string;
  onPick: (id: string) => void;
}) {
  return (
    <div className="space-y-1.5">
      <div className="text-xs font-semibold uppercase tracking-wider text-[hsl(var(--muted-foreground))]">
        {title}
      </div>
      {candidates.length === 0 ? (
        <div className="text-xs italic text-[hsl(var(--muted-foreground))]">{emptyHint}</div>
      ) : (
        candidates.map((cand) => (
          <button
            key={cand.id}
            type="button"
            disabled={disabled}
            onClick={() => onPick(cand.id)}
            className="flex w-full items-center justify-between rounded border border-emerald-300 bg-emerald-50 px-2 py-1.5 text-left text-xs text-emerald-800 hover:bg-emerald-100 disabled:opacity-50"
          >
            <span className="truncate">{cand.label}</span>
            <span className="ml-2 font-mono text-[10px]">{cand.score.toFixed(2)}</span>
          </button>
        ))
      )}
    </div>
  );
}
