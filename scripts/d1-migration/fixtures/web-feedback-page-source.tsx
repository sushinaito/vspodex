import { requireAdminPage } from '@/lib/auth/admin';
import { getDb, userFeedback, userProfile, eq, desc } from '@tsukimi/db';
import { skipBuildTimeQuery } from '@/lib/db/build-time';
import { isFeedbackCategory, type FeedbackCategory } from '@/lib/feedback';

export const dynamic = 'force-dynamic';

const ADMIN_FEEDBACK_LIMIT = 50;

export default async function AdminFeedbackPage() {
  await requireAdminPage();
  const rows = skipBuildTimeQuery() ? [] : await loadFeedback();

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display text-2xl font-semibold">Feedback</h1>
        <p className="mt-1 text-sm text-[hsl(var(--muted-foreground))]">
          Newest {ADMIN_FEEDBACK_LIMIT} reports, signed-in and anonymous. Bodies stay off
          public pages and off the grok review role.
        </p>
      </div>
      {rows.length === 0 ? (
        <p className="text-sm text-[hsl(var(--muted-foreground))]">No feedback yet.</p>
      ) : (
        <ul className="space-y-3">
          {rows.map((row) => (
            <li
              key={row.id}
              className="rounded-lg border border-[hsl(var(--border))] p-4"
            >
              <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2 text-sm">
                <span className="font-medium">
                  {row.username ? (
                    <>
                      {row.displayName}{' '}
                      <span className="font-mono text-[hsl(var(--muted-foreground))]">
                        @{row.username}
                      </span>
                    </>
                  ) : (
                    'Anonymous'
                  )}
                </span>
                <span className="font-mono text-xs text-[hsl(var(--muted-foreground))]">
                  {row.createdAt.toISOString()}
                </span>
              </div>
              <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-[hsl(var(--muted-foreground))]">
                {categoryLabel(row.category)}
              </p>
              <p className="whitespace-pre-wrap text-sm leading-6">{row.body}</p>
              {row.pagePath || row.userAgent ? (
                <p className="mt-2 break-all font-mono text-[11px] leading-5 text-[hsl(var(--muted-foreground))]">
                  {row.pagePath ? <span>{row.pagePath}</span> : null}
                  {row.pagePath && row.userAgent ? ' · ' : null}
                  {row.userAgent ? <span>{row.userAgent}</span> : null}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function loadFeedback() {
  return getDb()
    .select({
      id: userFeedback.id,
      category: userFeedback.category,
      body: userFeedback.body,
      pagePath: userFeedback.pagePath,
      userAgent: userFeedback.userAgent,
      createdAt: userFeedback.createdAt,
      username: userProfile.username,
      displayName: userProfile.displayName,
    })
    .from(userFeedback)
    .leftJoin(userProfile, eq(userFeedback.userId, userProfile.id))
    .orderBy(desc(userFeedback.createdAt))
    .limit(ADMIN_FEEDBACK_LIMIT);
}

function categoryLabel(value: string): string {
  if (!isFeedbackCategory(value)) return value;
  return englishCategoryLabel(value);
}

function englishCategoryLabel(category: FeedbackCategory): string {
  switch (category) {
    case 'bug':
      return 'Bug';
    case 'idea':
      return 'Idea';
    case 'other':
      return 'Other';
    default: {
      const _never: never = category;
      return _never;
    }
  }
}
