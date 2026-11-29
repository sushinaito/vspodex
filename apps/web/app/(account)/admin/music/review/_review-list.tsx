'use client';

import { useState, useTransition, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import {
  bulkApproveAsCoversAction,
  bulkRejectPerformancesAction,
} from '@/lib/actions/performance';
import type { PendingPerformanceRow } from '@/lib/music/review-queries';
import { ReviewRow } from './_review-row';

interface Props {
  rows: PendingPerformanceRow[];
}

export function ReviewList({ rows }: Props) {
  const router = useRouter();
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [pending, startTransition] = useTransition();
  const [feedback, setFeedback] = useState<string | null>(null);

  const visibleIds = useMemo(() => rows.map((r) => r.id), [rows]);
  const allSelected = selectedIds.size > 0 && visibleIds.every((id) => selectedIds.has(id));
  const someSelected = selectedIds.size > 0 && !allSelected;

  function toggle(id: string, next: boolean) {
    setSelectedIds((prev) => {
      const copy = new Set(prev);
      if (next) copy.add(id);
      else copy.delete(id);
      return copy;
    });
  }

  function toggleAll() {
    setSelectedIds((prev) => {
      if (allSelected) {
        const copy = new Set(prev);
        for (const id of visibleIds) copy.delete(id);
        return copy;
      }
      const copy = new Set(prev);
      for (const id of visibleIds) copy.add(id);
      return copy;
    });
  }

  function clearSelection() {
    setSelectedIds(new Set());
  }

  function bulkApprove() {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    if (!confirm(
      `Approve ${ids.length} performance(s) as covers? Each row gets a freshly created song from its title — admins can dedupe later.`,
    )) {
      return;
    }
    setFeedback(null);
    startTransition(async () => {
      const result = await bulkApproveAsCoversAction(ids);
      if (!result.ok) {
        setFeedback(`Bulk approve failed: ${result.error}`);
        return;
      }
      setFeedback(
        `Approved ${result.performancesApproved}, created ${result.songsCreated} song(s).`,
      );
      clearSelection();
      router.refresh();
    });
  }

  function bulkReject() {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    if (!confirm(`Reject ${ids.length} performance(s)?`)) return;
    setFeedback(null);
    startTransition(async () => {
      const result = await bulkRejectPerformancesAction(ids);
      if (!result.ok) {
        setFeedback(`Bulk reject failed: ${result.error}`);
        return;
      }
      setFeedback(`Rejected ${result.performancesRejected}.`);
      clearSelection();
      router.refresh();
    });
  }

  return (
    <div className="space-y-3">
      <div className="sticky top-0 z-10 -mx-2 flex flex-wrap items-center gap-3 border-b border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-2 text-sm">
        <label className="inline-flex items-center gap-2">
          <input
            type="checkbox"
            checked={allSelected}
            ref={(el) => {
              if (el) el.indeterminate = someSelected;
            }}
            onChange={toggleAll}
            disabled={pending || rows.length === 0}
            className="h-4 w-4"
          />
          <span className="text-xs text-[hsl(var(--muted-foreground))]">
            {selectedIds.size === 0
              ? 'Select all on page'
              : `${selectedIds.size} selected`}
          </span>
        </label>

        {selectedIds.size > 0 && (
          <>
            <button
              type="button"
              onClick={bulkApprove}
              disabled={pending}
              className="rounded border border-emerald-300 bg-emerald-50 px-3 py-1 text-xs font-medium text-emerald-800 hover:bg-emerald-100 disabled:opacity-50"
            >
              {pending ? 'Working...' : `Approve ${selectedIds.size} as covers`}
            </button>
            <button
              type="button"
              onClick={bulkReject}
              disabled={pending}
              className="rounded border border-rose-300 bg-rose-50 px-3 py-1 text-xs font-medium text-rose-800 hover:bg-rose-100 disabled:opacity-50"
            >
              Reject {selectedIds.size}
            </button>
            <button
              type="button"
              onClick={clearSelection}
              disabled={pending}
              className="rounded border border-[hsl(var(--border))] px-3 py-1 text-xs hover:bg-[hsl(var(--muted))]"
            >
              Clear
            </button>
          </>
        )}

        {feedback && (
          <span className="ml-auto text-xs text-[hsl(var(--muted-foreground))]">
            {feedback}
          </span>
        )}
      </div>

      {rows.map((row) => (
        <ReviewRow
          key={row.id}
          row={row}
          selected={selectedIds.has(row.id)}
          onToggleSelected={toggle}
          disableSelection={pending}
        />
      ))}
    </div>
  );
}
