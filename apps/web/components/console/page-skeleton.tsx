/**
 * Route-level loading skeleton: the Console page shell (`.ts-cs-main`) with
 * placeholder blocks where the breadcrumb, title and first rows will land,
 * so the real page slides in without a layout jump.
 *
 * Deliberately NOT the old `.ts-cs-shell` + `aside.ts-cs-sidebar` markup.
 * The real rail is mounted by AppChrome outside `<main>`; a skeleton that
 * carried its own sidebar painted a second, empty rail inside the content
 * column while a route streamed in. Text-free on purpose: `loading.tsx`
 * under `app/[locale]/` receives no params, and the `(account)` one should
 * not spend a cookie read on a placeholder.
 */
export function ConsolePageSkeleton({ rows = 6 }: { rows?: number }) {
  return (
    <div className="ts-cs-main" aria-busy="true" aria-live="polite">
      <div className="ts-cs-topbar">
        <div className="ts-skeleton-block" style={{ height: 12, maxWidth: 160, borderRadius: 4 }} />
        <div className="ts-cs-pageheader">
          <div className="ts-skeleton-block" style={{ height: 28, maxWidth: 260, borderRadius: 6 }} />
        </div>
      </div>
      <div className="ts-feed-skeleton">
        <div className="ts-feed-skeleton__head" />
        <div className="ts-feed-skeleton__rows">
          {Array.from({ length: rows }, (_, i) => (
            <div key={i} className="ts-feed-skeleton__row" />
          ))}
        </div>
      </div>
    </div>
  );
}
