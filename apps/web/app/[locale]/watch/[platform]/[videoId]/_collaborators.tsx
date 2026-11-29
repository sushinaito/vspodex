import { getStreamCollaborators } from '@/lib/collaborators/queries';
import type { Locale } from '@/lib/i18n';
import { withSlotDeadline } from './_slot-deadline';
import { CollaboratorChips } from './_collaborator-chips';
import { LiveCollaboratorChips } from './_live-collaborator-chips';

export async function CollaboratorsRow({streamId, locale, refreshEnabled = false}: {
  streamId: string; locale: Locale; refreshEnabled?: boolean;
}) {
  const initial = await withSlotDeadline('collaboratorsRow', [], () => getStreamCollaborators(streamId));
  return refreshEnabled ? <LiveCollaboratorChips initial={initial} locale={locale} /> : <CollaboratorChips collabs={initial} locale={locale} />;
}
