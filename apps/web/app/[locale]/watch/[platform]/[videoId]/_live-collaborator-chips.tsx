'use client';
import type { StreamCollaboratorRow } from '@/lib/collaborators/types';
import type { Locale } from '@/lib/i18n';
import { refreshedChips } from '@/lib/collaborators/refresh';
import { useCollaboratorRefresh } from './_collaborator-refresh';
import { CollaboratorChips } from './_collaborator-chips';
export function LiveCollaboratorChips({
  initial,
  locale,
}: {
  initial: StreamCollaboratorRow[];
  locale: Locale;
}) {
  const update = useCollaboratorRefresh();
  return (
    <CollaboratorChips
      collabs={refreshedChips(initial, update?.snapshot ?? null)}
      locale={locale}
    />
  );
}
