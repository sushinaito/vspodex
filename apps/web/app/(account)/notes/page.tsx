import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { getSession } from '@/lib/auth/session';
import { listMyNotes, MY_NOTES_LIMIT, type MyNoteRow } from '@/lib/notes/queries';
import { ConsolePageShell } from '@/components/console/page-shell';
import { translate } from '@/lib/i18n';
import { getRequestLocale, tFor } from '@/lib/i18n-server';
import { avatarAt, thumbAt } from '@/lib/img';
import {
  NotesBoard,
  NotesSearchInput,
  NotesSearchProvider,
  NotesSummary,
  type StreamGroup,
} from './_notes-view';

export const dynamic = 'force-dynamic';

export async function generateMetadata(): Promise<Metadata> {
  const locale = await getRequestLocale();
  return { title: translate(locale, 'notes.title') };
}

/**
 * Collapse the flat note list into one entry per stream, preserving the
 * query's most-recent-first order. The first note in a group is therefore
 * also the group's most recent, which is what the card's date shows.
 */
function groupByStream(notes: MyNoteRow[]): StreamGroup[] {
  const order: string[] = [];
  const groups = new Map<string, StreamGroup>();
  for (const n of notes) {
    let g = groups.get(n.stream.id);
    if (!g) {
      g = {
        streamId: n.stream.id,
        title: n.stream.title,
        thumbnail: thumbAt(n.stream.thumbnailUrl, 'mq'),
        platform: n.stream.platform,
        platformVideoId: n.stream.platformVideoId,
        status: n.stream.status,
        channelSlug: n.channel.slug,
        channelName: n.channel.displayName,
        channelAvatar: avatarAt(n.channel.avatarUrl, 36),
        notes: [],
      };
      groups.set(n.stream.id, g);
      order.push(n.stream.id);
    }
    g.notes.push({
      id: n.id,
      body: n.body,
      positionSeconds: n.positionSeconds,
      createdAt: n.createdAt,
    });
  }
  return order.map((id) => groups.get(id)!);
}

export default async function NotesPage() {
  const session = await getSession();
  if (!session?.profile) redirect('/login?next=/notes');
  const locale = await getRequestLocale(session);
  const t = tFor(locale);

  const notes = await listMyNotes(session.profile.id);
  const groups = groupByStream(notes);

  return (
    <NotesSearchProvider groups={groups} capped={notes.length >= MY_NOTES_LIMIT ? MY_NOTES_LIMIT : null}>
      <ConsolePageShell
        active="notes"
        crumb={[{ label: t('nav.personal') }, { label: t('notes.title') }]}
        title={t('notes.title')}
        sub={<NotesSummary />}
        headerRight={groups.length > 0 ? <NotesSearchInput /> : undefined}
        breadcrumbAriaLabel={t('breadcrumb.aria')}
      >
        <NotesBoard />
      </ConsolePageShell>
    </NotesSearchProvider>
  );
}
