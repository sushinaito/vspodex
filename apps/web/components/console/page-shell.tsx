import { HoverableLink } from '@/components/hoverable-link';
import { Icon } from './icon';
import type { ConsoleNavKey } from './routes';

interface Crumb {
  label: string;
  href?: string;
}

interface Props {
  className?: string;
  /** Reserved — the persistent sidebar derives the active key from the URL.
      Pages can still pass an override here for unusual routes (e.g. when
      one path needs to highlight a different sidebar item). */
  active?: ConsoleNavKey;
  crumb: Crumb[];
  title?: string;
  /** Accepts a node so a page can render a reactive subtitle (e.g. /notes
      swaps the total count for a live search-result summary). */
  sub?: React.ReactNode;
  headerRight?: React.ReactNode;
  /** Required. This used to fall back to `translate(getRequestLocale(), …)`,
      but that made the shell read a cookie — and a cookie read anywhere in a
      page's tree forces the whole route dynamic, which is what left the site
      with `no-store` on every response. Every caller already passes it. */
  breadcrumbAriaLabel: string;
  children: React.ReactNode;
}

/**
 * Page chrome shared by every Console-redesign route. Renders the
 * breadcrumb, page-title block, and main column.
 *
 * The desktop sidebar and mobile bottom bar are mounted in `app/layout.tsx`
 * so they persist across navigation — this shell now owns only the per-page
 * content, not the surrounding rail.
 */
export function ConsolePageShell({
  className,
  crumb,
  title,
  sub,
  headerRight,
  breadcrumbAriaLabel,
  children,
}: Props) {
  return (
    <div className={['ts-cs-main', className].filter(Boolean).join(' ')}>
      <div className="ts-cs-topbar">
        {crumb.length > 0 && (
          <nav className="ts-cs-topbar__crumbs" aria-label={breadcrumbAriaLabel}>
            <ol>
              {crumb.map((c, i) => {
                const isLast = i === crumb.length - 1;
                return (
                  <li key={`${c.label}-${i}`} className="inline-flex items-center gap-1">
                    {i > 0 && <Icon name="chevR" size={11} />}
                    {c.href && !isLast ? (
                      // Chrome link, re-rendered every AutoRefresh tick on the
                      // pages that pass `{ href: '/' }` — the home page is
                      // force-dynamic while ISR is off, so a default viewport
                      // prefetch here SSR-renders it per tick (#903 pattern).
                      <HoverableLink href={c.href} prefetch={false}>
                        {c.label}
                      </HoverableLink>
                    ) : (
                      <span
                        style={{ color: isLast ? 'var(--ts-ink)' : 'var(--ts-ink-mute-text)' }}
                        aria-current={isLast ? 'page' : undefined}
                      >
                        {c.label}
                      </span>
                    )}
                  </li>
                );
              })}
            </ol>
          </nav>
        )}
        {(title || headerRight) && (
          <div className="ts-cs-pageheader">
            <div>
              {title && <h1 className="ts-cs-pageheader__title">{title}</h1>}
              {sub && <div className="ts-cs-pageheader__sub">{sub}</div>}
            </div>
            {headerRight && <div className="ts-cs-pageheader__actions">{headerRight}</div>}
          </div>
        )}
      </div>
      {children}
    </div>
  );
}
