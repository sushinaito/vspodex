import { requireAdminPage } from '@/lib/auth/admin';
import { AddChannelForm } from './_form';

export default async function NewChannelPage() {
  await requireAdminPage();
  return (
    <div className="space-y-4">
      <h1 className="font-display text-2xl font-semibold">Add a channel</h1>
      <p className="text-sm text-[hsl(var(--muted-foreground))]">
        Paste a YouTube channel URL (e.g. <code className="rounded bg-[hsl(var(--muted))] px-1">https://www.youtube.com/@AZKi_VSpo</code>)
        or a Twitch URL (<code className="rounded bg-[hsl(var(--muted))] px-1">https://www.twitch.tv/example</code>). New
        channels start in <em>pending</em> and won&rsquo;t appear publicly until approved.
      </p>
      <AddChannelForm />
    </div>
  );
}
