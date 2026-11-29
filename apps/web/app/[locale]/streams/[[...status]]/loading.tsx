/**
 * Skeleton for /streams. The route runs a list query + collab lookup + the
 * cached facet cross-tab per render, so a placeholder that matches the real
 * page's anatomy (title, status tabs, filter triggers, card grid) keeps the
 * layout from jumping when the content arrives.
 *
 * `.ts-cs-main` (not `.ts-page`) so the placeholder occupies the same column
 * as the page that replaces it, and `.ts-cs-grid` so the card skeletons sit
 * exactly where the console grid's cards will — the two containers break
 * columns at the same widths.
 */
export default function Loading() {
  return (
    <div className="ts-cs-main" aria-busy="true" aria-live="polite">
      {/* Breadcrumb + page title. */}
      <div className="ts-skeleton-line" style={{ width: 120, marginTop: 0 }} />
      <div
        className="ts-skeleton-line"
        style={{ width: 180, height: '1.4rem', marginTop: '0.8rem', marginBottom: '1.4rem' }}
      />
      {/* The three status tabs, in their tray. */}
      <div
        style={{
          display: 'inline-flex',
          gap: 4,
          padding: 4,
          marginBottom: '1.25rem',
          border: '1px solid var(--ts-line)',
          borderRadius: 10,
          background: 'var(--ts-bg-3)',
        }}
      >
        {Array.from({ length: 3 }, (_, i) => (
          <div
            key={i}
            className="ts-skeleton-block"
            style={{ width: 96, height: 34, borderRadius: 7 }}
          />
        ))}
      </div>
      {/* Section header, then the row of filter triggers. */}
      <div className="ts-skeleton-line" style={{ width: 140, height: '1rem', marginTop: 0 }} />
      <div
        style={{
          display: 'flex',
          gap: '0.5rem',
          flexWrap: 'wrap',
          margin: '1rem 0',
        }}
      >
        {Array.from({ length: 5 }, (_, i) => (
          <div
            key={i}
            className="ts-skeleton-block"
            style={{ width: 80, height: 32, borderRadius: 999 }}
          />
        ))}
      </div>
      <div className="ts-cs-grid">
        {Array.from({ length: 12 }, (_, i) => (
          <div key={i} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div
              className="ts-skeleton-block"
              style={{ aspectRatio: '16 / 9', width: '100%', borderRadius: 8 }}
            />
            <div className="ts-skeleton-line ts-skeleton-line--title" />
            <div className="ts-skeleton-line ts-skeleton-line--meta" />
          </div>
        ))}
      </div>
    </div>
  );
}
